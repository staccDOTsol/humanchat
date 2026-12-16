import XCTest
@testable import HumanChat

@MainActor
final class ChatViewModelTests: XCTestCase {
    private struct Harness {
        let vm: ChatViewModel
        let model: AppModel
        let api: FakeAPI
        let passkeys: FakePasskeys
        let recorder: SocketRecorder
    }

    private func makeChat(human: Human, configure: (FakeAPI) -> Void = { _ in }) -> Harness {
        let api = FakeAPI()
        api.meResult = .success(human)
        configure(api)
        let passkeys = FakePasskeys()
        let model = AppModel(api: api, passkeys: passkeys)
        let recorder = SocketRecorder()
        let vm = ChatViewModel(model: model, socketFactory: recorder.factory(), reconnectDelayNs: 0)
        return Harness(vm: vm, model: model, api: api, passkeys: passkeys, recorder: recorder)
    }

    private func readyFrame(human: Human, fresh: Bool = true, messages: [[String: Any]] = []) -> [String: Any] {
        [
            "type": "ready",
            "mode": "chat",
            "room": "lounge",
            "you": [
                "id": human.id,
                "name": human.name,
                "status": human.status.rawValue,
                "standing": human.standing,
                "freshUntil": human.freshUntil,
                "fresh": fresh,
            ],
            "messages": messages,
        ]
    }

    private func messageObject(id: Int, author: String, name: String = "Brave Fox 321", text: String) -> [String: Any] {
        ["id": id, "room": "lounge", "author": author, "name": name, "text": text, "at": 1_767_225_300_000]
    }

    // MARK: - Start and routing

    func testStartWithoutSessionRoutesToLogin() async {
        let h = makeChat(human: makeHuman(), configure: { $0.meResult = .failure(APIError(code: "auth", status: 401)) })
        await h.vm.start()
        XCTAssertEqual(h.model.screen, .login)
        XCTAssertTrue(h.recorder.sockets.isEmpty)
    }

    func testStartRoutesRemovedToGone() async {
        let h = makeChat(human: makeHuman(status: .removed))
        await h.vm.start()
        XCTAssertEqual(h.model.screen, .gone)
        XCTAssertTrue(h.recorder.sockets.isEmpty)
    }

    func testStartRoutesNonChatStatus() async {
        let applicant = makeChat(human: makeHuman(status: .applicant))
        await applicant.vm.start()
        XCTAssertEqual(applicant.model.screen, .interview)

        let disputed = makeChat(human: makeHuman(status: .disputed))
        await disputed.vm.start()
        XCTAssertEqual(disputed.model.screen, .dispute)
    }

    // MARK: - Ready and socket wiring

    func testStartConnectsAndReadyPopulatesState() async {
        let human = makeHuman(standing: 25)
        let h = makeChat(human: human)
        await h.vm.start()

        XCTAssertNotEqual(h.model.screen, .login)
        XCTAssertEqual(h.recorder.sockets.count, 1)
        let socket = h.recorder.sockets[0]
        XCTAssertTrue(socket.resumed)
        let request = h.recorder.requests[0]
        XCTAssertEqual(request.url?.absoluteString, "wss://humanchat.fyi/ws?mode=chat")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Origin"), "https://humanchat.fyi")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Sec-Fetch-Site"), "same-origin")

        XCTAssertFalse(h.vm.inputEnabled)
        XCTAssertFalse(h.vm.sendEnabled)
        XCTAssertEqual(h.vm.name, "Calm Otter 123")

        socket.emit(readyFrame(human: human, messages: [messageObject(id: 7, author: "h2", text: "hi there")]))
        await settle()

        XCTAssertEqual(h.vm.room, "lounge")
        XCTAssertEqual(h.vm.name, "Calm Otter 123")
        XCTAssertEqual(h.vm.standing, 25)
        XCTAssertTrue(h.vm.inputEnabled)
        XCTAssertTrue(h.vm.sendEnabled)
        XCTAssertFalse(h.vm.reauthVisible)
        XCTAssertEqual(h.vm.messages.count, 1)
        XCTAssertEqual(h.vm.messages[0].text, "hi there")
        XCTAssertEqual(h.vm.status, "")
        XCTAssertGreaterThanOrEqual(h.api.calls.filter { $0 == "me" }.count, 2)
    }

    func testReadyWithStaleSessionShowsReauth() async {
        let human = makeHuman()
        let h = makeChat(human: human)
        await h.vm.start()
        h.recorder.sockets[0].emit(readyFrame(human: human, fresh: false))
        XCTAssertTrue(h.vm.reauthVisible)
        XCTAssertTrue(h.vm.inputEnabled)
    }

    func testReauthVerifiesAndHidesButton() async {
        let human = makeHuman()
        let h = makeChat(human: human)
        h.passkeys.assertResult = .success(sampleAssertionPayload)
        h.api.reauthOptionsResult = .success(AuthenticationOptions(
            challenge: "cmVhdXRo",
            rpId: "humanchat.fyi",
            timeout: 300_000,
            allowCredentials: [CredentialDescriptorJSON(id: "Y3JlZA", type: "public-key", transports: nil)],
            userVerification: "required"
        ))
        h.api.reauthVerifyResult = .success(9_999_999_999_000)
        await h.vm.start()
        let socket = h.recorder.sockets[0]
        socket.emit(readyFrame(human: human, fresh: false))
        socket.emit(["type": "error", "code": "fresh_required"])
        XCTAssertTrue(h.vm.reauthVisible)
        XCTAssertEqual(h.vm.status, "Verify your passkey to keep sending.")
        XCTAssertTrue(h.vm.statusBad)

        h.vm.reauth()
        let done = await waitUntil { !h.vm.reauthVisible && h.vm.status == "Verified." }
        XCTAssertTrue(done)
        XCTAssertEqual(h.passkeys.assertCalls, ["cmVhdXRo"])
        XCTAssertTrue(h.api.calls.contains("reauthVerify"))
        XCTAssertEqual(h.vm.statusBad, false)
    }

    func testReauthFailureShowsPasskeyCopy() async {
        let human = makeHuman()
        let h = makeChat(human: human)
        h.api.reauthOptionsResult = .success(AuthenticationOptions(
            challenge: "cmVhdXRo", rpId: "humanchat.fyi", timeout: 300_000, allowCredentials: [], userVerification: "required"
        ))
        h.passkeys.assertResult = .failure(PasskeyError.cancelled)
        await h.vm.start()
        h.recorder.sockets[0].emit(readyFrame(human: human, fresh: false))
        h.vm.reauth()
        let done = await waitUntil { h.vm.status == "Passkey was cancelled." && !h.vm.reauthBusy }
        XCTAssertTrue(done)
        XCTAssertTrue(h.vm.reauthVisible)
        XCTAssertTrue(h.vm.statusBad)
    }

    // MARK: - Draft streaming

    func testStreamedEditFramesMatchWebDiff() async {
        let human = makeHuman()
        let h = makeChat(human: human)
        await h.vm.start()
        let socket = h.recorder.sockets[0]
        socket.emit(readyFrame(human: human))
        h.vm.userEdited("h")
        h.vm.userEdited("hello")
        h.vm.userEdited("helo")
        h.vm.userEdited("helo") // no-op, no frame

        XCTAssertEqual(socket.sentObjects.count, 3)
        XCTAssertEqual(socket.sentObjects[0]["type"] as? String, "edit")
        XCTAssertEqual(socket.sentObjects[0]["at"] as? Int, 0)
        XCTAssertEqual(socket.sentObjects[0]["del"] as? Int, 0)
        XCTAssertEqual(socket.sentObjects[0]["ins"] as? String, "h")
        XCTAssertEqual(socket.sentObjects[1]["at"] as? Int, 1)
        XCTAssertEqual(socket.sentObjects[1]["ins"] as? String, "ello")
        XCTAssertEqual(socket.sentObjects[2]["at"] as? Int, 3)
        XCTAssertEqual(socket.sentObjects[2]["del"] as? Int, 1)
        XCTAssertEqual(socket.sentObjects[2]["ins"] as? String, "")
        XCTAssertEqual(h.vm.input, "helo")
    }

    func testPasteBlockedShowsCopy() {
        let h = makeChat(human: makeHuman())
        h.vm.pasteBlocked()
        XCTAssertEqual(h.vm.status, "Paste is off. Type it.")
        XCTAssertTrue(h.vm.statusBad)
    }

    // MARK: - Sending

    func testSendBlockedBeforeConnect() {
        let h = makeChat(human: makeHuman())
        h.vm.sendMessage()
        XCTAssertEqual(h.vm.status, "Not connected yet.")
        XCTAssertTrue(h.vm.statusBad)
    }

    func testSendMessageAndOwnMessageConfirmation() async {
        let human = makeHuman()
        let h = makeChat(human: human)
        await h.vm.start()
        let socket = h.recorder.sockets[0]
        socket.emit(readyFrame(human: human))

        h.vm.userEdited("hi")
        h.vm.sendMessage()
        XCTAssertTrue(h.vm.awaiting)
        XCTAssertFalse(h.vm.sendEnabled)
        let sendFrame = try? XCTUnwrap(socket.sentObjects.last)
        XCTAssertEqual(sendFrame?["type"] as? String, "send")
        XCTAssertEqual(sendFrame?["text"] as? String, "hi")

        // Another human's message does not confirm ours.
        socket.emit(["type": "message", "message": messageObject(id: 1, author: "h2", text: "yo")])
        await settle()
        XCTAssertTrue(h.vm.awaiting)
        XCTAssertEqual(h.vm.messages.count, 1)

        // Our own message confirms the draft and clears the field.
        socket.emit(["type": "message", "message": messageObject(id: 2, author: human.id, name: human.name, text: "hi")])
        await settle()
        XCTAssertFalse(h.vm.awaiting)
        XCTAssertEqual(h.vm.input, "")
        XCTAssertTrue(h.vm.sendEnabled)
        XCTAssertEqual(h.vm.messages.count, 2)
        XCTAssertEqual(h.vm.messages.last?.author, human.id)
    }

    func testWhitespaceOnlyMessageIsNotSent() async {
        let human = makeHuman()
        let h = makeChat(human: human)
        await h.vm.start()
        let socket = h.recorder.sockets[0]
        socket.emit(readyFrame(human: human))
        h.vm.userEdited("   ")
        let before = socket.sentObjects.count
        h.vm.sendMessage()
        XCTAssertFalse(h.vm.awaiting)
        XCTAssertEqual(socket.sentObjects.count, before)
    }

    func testSendErrorResetsAwaitingWithCopy() async {
        let human = makeHuman()
        let h = makeChat(human: human)
        await h.vm.start()
        let socket = h.recorder.sockets[0]
        socket.emit(readyFrame(human: human))
        h.vm.userEdited("hello")
        h.vm.sendMessage()
        socket.emit(["type": "error", "code": "typing"])
        XCTAssertFalse(h.vm.awaiting)
        XCTAssertTrue(h.vm.sendEnabled)
        XCTAssertEqual(h.vm.status, "Type it yourself, a little slower.")
        XCTAssertTrue(h.vm.statusBad)

        socket.emit(["type": "error", "code": "rate"])
        XCTAssertEqual(h.vm.status, "Slow down a little.")

        socket.emit(["type": "error", "code": "fresh_required"])
        XCTAssertTrue(h.vm.reauthVisible)
        XCTAssertEqual(h.vm.status, "Verify your passkey to keep sending.")
    }

    func testHistoryKeepsLast200Messages() async {
        let human = makeHuman()
        let h = makeChat(human: human)
        await h.vm.start()
        let socket = h.recorder.sockets[0]
        socket.emit(readyFrame(human: human, messages: [messageObject(id: 1, author: "h2", text: "one")]))
        for id in 2...207 {
            socket.emit(["type": "message", "message": messageObject(id: id, author: "h2", text: "m\(id)")])
        }
        await settle()
        XCTAssertEqual(h.vm.messages.count, 200)
        XCTAssertEqual(h.vm.messages.first?.id, 8)
        XCTAssertEqual(h.vm.messages.last?.id, 207)
    }

    // MARK: - Flagging

    func testFlaggingWorksForProvenAndNotForProbation() async {
        let proven = makeHuman(status: .proven)
        let h = makeChat(human: proven)
        await h.vm.start()
        let socket = h.recorder.sockets[0]
        socket.emit(readyFrame(human: proven, messages: [
            messageObject(id: 3, author: "h2", text: "other"),
            messageObject(id: 4, author: proven.id, name: proven.name, text: "mine"),
        ]))
        XCTAssertTrue(h.vm.canFlag)
        h.vm.flag(h.vm.messages[0])
        let flagged = await waitUntil { h.vm.flaggedIds.contains(3) }
        XCTAssertTrue(flagged)
        XCTAssertEqual(h.api.flagTargets, ["h2"])
        XCTAssertTrue(h.vm.flagBusyIds.isEmpty)

        // Own message is ignored.
        h.vm.flag(h.vm.messages[1])
        await settle()
        XCTAssertEqual(h.api.flagTargets, ["h2"])

        let probation = makeHuman(id: "p1", status: .probation)
        let p = makeChat(human: probation)
        await p.vm.start()
        let pSocket = p.recorder.sockets[0]
        pSocket.emit(readyFrame(human: probation, messages: [messageObject(id: 9, author: "h2", text: "other")]))
        XCTAssertFalse(p.vm.canFlag)
        p.vm.flag(p.vm.messages[0])
        await settle()
        XCTAssertTrue(p.api.flagTargets.isEmpty)
    }

    func testFlagFailureShowsCopyAndReenables() async {
        let proven = makeHuman(status: .proven)
        let h = makeChat(human: proven, configure: { $0.flagResult = .failure(APIError(code: "limit", status: 403)) })
        await h.vm.start()
        let socket = h.recorder.sockets[0]
        socket.emit(readyFrame(human: proven, messages: [messageObject(id: 3, author: "h2", text: "other")]))
        h.vm.flag(h.vm.messages[0])
        let failed = await waitUntil { h.vm.status == "Cannot flag right now." }
        XCTAssertTrue(failed)
        XCTAssertTrue(h.vm.statusBad)
        XCTAssertFalse(h.vm.flaggedIds.contains(3))
        XCTAssertTrue(h.vm.flagBusyIds.isEmpty)
    }

    // MARK: - Profile-derived buttons and actions

    func testProfileGatingForProbation() async {
        let human = makeHuman(status: .probation, standing: 0)
        let h = makeChat(human: human)
        await h.vm.start()
        h.recorder.sockets[0].emit(readyFrame(human: human))
        XCTAssertTrue(h.vm.presaleDisabled)
        XCTAssertTrue(h.vm.vouchDisabled)
        XCTAssertEqual(h.vm.vouchHint, "Unlocks when proven")
        XCTAssertEqual(h.vm.presaleButtonTitle, "Hold my spot")
        XCTAssertEqual(h.vm.presaleStateText, "No spot held")
        XCTAssertEqual(h.vm.nameEditTitle, "Edit name")
        XCTAssertFalse(h.vm.nameEditDisabled)
        XCTAssertFalse(h.vm.doorsVisible)
    }

    func testFrozenAndNamedProfileGating() async {
        let frozen = makeHuman(status: .proven, frozen: true)
        let h = makeChat(human: frozen)
        await h.vm.start()
        h.recorder.sockets[0].emit(readyFrame(human: frozen))
        XCTAssertFalse(h.vm.presaleDisabled)
        XCTAssertTrue(h.vm.vouchDisabled)
        XCTAssertEqual(h.vm.vouchHint, "Invites are paused")
        XCTAssertTrue(h.vm.doorsVisible)

        let named = makeHuman(nameEdited: true, status: .proven)
        let n = makeChat(human: named)
        await n.vm.start()
        n.recorder.sockets[0].emit(readyFrame(human: named))
        XCTAssertTrue(n.vm.nameEditDisabled)
        XCTAssertEqual(n.vm.nameEditTitle, "Name set")
    }

    func testPresaleToggleReserveAndRelease() async {
        let human = makeHuman(status: .proven, presaleHeld: false)
        let h = makeChat(human: human)
        await h.vm.start()
        h.recorder.sockets[0].emit(readyFrame(human: human))
        XCTAssertEqual(h.vm.presaleButtonTitle, "Hold my spot")

        h.api.presaleReserveResult = .success(true)
        h.api.meResult = .success(makeHuman(status: .proven, presaleHeld: true))
        h.vm.togglePresale()
        var done = await waitUntil { h.vm.presaleHeld && h.vm.status == "1 spot held" }
        XCTAssertTrue(done)
        XCTAssertEqual(h.vm.presaleButtonTitle, "Release spot")
        XCTAssertEqual(h.vm.presaleStateText, "1 spot held")
        XCTAssertEqual(h.api.calls.filter { $0 == "presaleReserve" }.count, 1)

        h.api.presaleCancelResult = .success(false)
        h.api.meResult = .success(makeHuman(status: .proven, presaleHeld: false))
        h.vm.togglePresale()
        done = await waitUntil { !h.vm.presaleHeld && h.vm.status == "Spot released" }
        XCTAssertTrue(done)
        XCTAssertEqual(h.vm.presaleStateText, "No spot held")
        XCTAssertEqual(h.api.calls.filter { $0 == "presaleCancel" }.count, 1)
    }

    func testPresaleErrors() async {
        let human = makeHuman(status: .proven, presaleHeld: false)
        let h = makeChat(human: human, configure: { $0.presaleReserveResult = .failure(APIError(code: "full", status: 409)) })
        await h.vm.start()
        h.recorder.sockets[0].emit(readyFrame(human: human))
        h.vm.togglePresale()
        let done = await waitUntil { h.vm.status == "No spots left." }
        XCTAssertTrue(done)
        XCTAssertTrue(h.vm.statusBad)
        XCTAssertFalse(h.vm.presaleHeld)
    }

    func testMakeInviteShowsLinkAndHandlesStandingError() async {
        let human = makeHuman(status: .proven, standing: 25)
        let h = makeChat(human: human)
        await h.vm.start()
        h.recorder.sockets[0].emit(readyFrame(human: human))

        h.api.vouchResult = .success(VouchResult(code: "abc", path: "/v/abc", expiresAt: 42))
        h.vm.makeInvite()
        var done = await waitUntil { h.vm.inviteLink == "https://humanchat.fyi/v/abc" }
        XCTAssertTrue(done)
        XCTAssertEqual(h.vm.status, "Invite ready.")
        XCTAssertFalse(h.vm.statusBad)

        h.api.vouchResult = .failure(APIError(code: "standing", status: 403))
        h.vm.makeInvite()
        done = await waitUntil { h.vm.status == "You need 25 standing to invite." }
        XCTAssertTrue(done)
        XCTAssertTrue(h.vm.statusBad)
        XCTAssertEqual(h.vm.inviteLink, "https://humanchat.fyi/v/abc")
    }

    func testNameEditAndSave() async {
        let human = makeHuman(status: .proven)
        let h = makeChat(human: human)
        await h.vm.start()
        h.recorder.sockets[0].emit(readyFrame(human: human))
        h.vm.toggleNameRow()
        XCTAssertTrue(h.vm.nameRowVisible)

        h.api.updateNameResult = .success("Brave Fox 321")
        h.api.meResult = .success(makeHuman(name: "Brave Fox 321", nameEdited: true))
        h.vm.newName = "  Brave Fox 321  "
        h.vm.saveName()
        var done = await waitUntil { h.vm.name == "Brave Fox 321" && !h.vm.nameRowVisible && h.vm.nameEditTitle == "Name set" }
        XCTAssertTrue(done)
        XCTAssertEqual(h.vm.newName, "")
        XCTAssertEqual(h.vm.status, "Name saved.")
        XCTAssertTrue(h.vm.nameEditDisabled)

        h.api.updateNameResult = .failure(APIError(code: "invalid_name", status: 400))
        h.vm.newName = "x"
        h.vm.saveName()
        done = await waitUntil { h.vm.status == "Use two words and three digits." }
        XCTAssertTrue(done)
        XCTAssertTrue(h.vm.statusBad)
    }

    func testLogoutClearsSessionAndShowsLanding() async {
        let human = makeHuman(status: .proven)
        let h = makeChat(human: human)
        await h.vm.start()
        let socket = h.recorder.sockets[0]
        socket.emit(readyFrame(human: human))

        h.vm.logout()
        let done = await waitUntil { h.model.screen == .landing }
        XCTAssertTrue(done)
        XCTAssertTrue(h.api.calls.contains("logout"))
        XCTAssertEqual(h.api.clearedSession, 1)
        XCTAssertTrue(socket.cancelled)
        XCTAssertNil(h.model.me)
    }

    // MARK: - Close, reconnect, and routing

    func testUnexpectedCloseReconnectsAndReadyRestoresChat() async {
        let human = makeHuman()
        let h = makeChat(human: human)
        await h.vm.start()
        let first = h.recorder.sockets[0]
        first.emit(readyFrame(human: human))
        first.close(1006)

        var reconnected = await waitUntil { h.recorder.sockets.count == 2 }
        XCTAssertTrue(reconnected)
        let second = h.recorder.sockets[1]
        XCTAssertTrue(second.resumed)
        XCTAssertEqual(h.vm.status, "Reconnecting...")
        XCTAssertTrue(h.vm.statusBad)
        XCTAssertFalse(h.vm.inputEnabled)
        XCTAssertFalse(h.vm.sendEnabled)

        second.emit(readyFrame(human: human))
        XCTAssertTrue(h.vm.inputEnabled)
        XCTAssertTrue(h.vm.sendEnabled)
        XCTAssertEqual(h.vm.status, "")
        reconnected = h.recorder.sockets.count == 2
        XCTAssertTrue(reconnected)
    }

    func testCloseCode4000AndReplacedDoNotReconnect() async {
        let human = makeHuman()
        let h = makeChat(human: human)
        await h.vm.start()
        let socket = h.recorder.sockets[0]
        socket.emit(readyFrame(human: human))
        socket.close(4000)
        try? await Task.sleep(nanoseconds: 60_000_000)
        XCTAssertEqual(h.recorder.sockets.count, 1)

        socket.emit(["type": "error", "code": "replaced"])
        socket.close(1006)
        try? await Task.sleep(nanoseconds: 60_000_000)
        XCTAssertEqual(h.recorder.sockets.count, 1)
    }

    func testCloseWithoutSessionShowsLanding() async {
        let human = makeHuman()
        let h = makeChat(human: human)
        await h.vm.start()
        let socket = h.recorder.sockets[0]
        socket.emit(readyFrame(human: human))
        h.api.meResult = .failure(APIError(code: "auth", status: 401))
        socket.close(1006)
        let landed = await waitUntil { h.model.screen == .landing }
        XCTAssertTrue(landed)
        XCTAssertEqual(h.recorder.sockets.count, 1)
    }

    func testCloseWithDisputedHumanRoutesToDispute() async {
        let human = makeHuman()
        let h = makeChat(human: human)
        await h.vm.start()
        let socket = h.recorder.sockets[0]
        socket.emit(readyFrame(human: human))
        h.api.meResult = .success(makeHuman(status: .disputed))
        socket.close(1006)
        let routed = await waitUntil { h.model.screen == .dispute }
        XCTAssertTrue(routed)
        XCTAssertEqual(h.recorder.sockets.count, 1)
    }

    func testClosedErrorFrameRoutesByStatus() async {
        let human = makeHuman()
        let h = makeChat(human: human)
        await h.vm.start()
        let socket = h.recorder.sockets[0]
        socket.emit(readyFrame(human: human))
        h.api.meResult = .success(makeHuman(status: .disputed))
        socket.emit(["type": "error", "code": "closed"])
        let routed = await waitUntil { h.model.screen == .dispute }
        XCTAssertTrue(routed)

        // Subsequent close callbacks are ignored because the view model is leaving.
        socket.close(1006)
        await settle()
        XCTAssertEqual(h.recorder.sockets.count, 1)
    }

    func testLeaveCancelsSocketWithoutReconnect() async {
        let human = makeHuman()
        let h = makeChat(human: human)
        await h.vm.start()
        let socket = h.recorder.sockets[0]
        socket.emit(readyFrame(human: human))
        h.vm.leave()
        XCTAssertTrue(socket.cancelled)
        socket.close(1006)
        try? await Task.sleep(nanoseconds: 60_000_000)
        XCTAssertEqual(h.recorder.sockets.count, 1)
    }

    // MARK: - Invite uses, power, rank, advanced

    func testMakeInviteSendsChosenUsesClampedAndShowsLabel() async {
        let human = makeHuman(status: .proven, standing: 25)
        let h = makeChat(human: human)
        await h.vm.start()
        h.recorder.sockets[0].emit(readyFrame(human: human))
        XCTAssertEqual(h.vm.inviteUsesLabel, "Good for 1 use")

        h.vm.inviteUsesText = "3"
        h.api.vouchResult = .success(VouchResult(code: "abc", path: "/v/abc", expiresAt: 42, uses: 3, power: 0))
        h.vm.makeInvite()
        let done = await waitUntil { h.vm.inviteLink == "https://humanchat.fyi/v/abc" }
        XCTAssertTrue(done)
        XCTAssertEqual(h.api.vouchUsesCalls, [3])
        XCTAssertEqual(h.vm.inviteLinkUses, 3)
        XCTAssertEqual(h.vm.inviteUsesLabel, "Good for 3 uses")

        h.vm.inviteUsesText = "0"
        XCTAssertEqual(h.vm.inviteUses, 1)
        h.vm.inviteUsesText = "-5"
        XCTAssertEqual(h.vm.inviteUses, 1)
        h.vm.inviteUsesText = ""
        XCTAssertEqual(h.vm.inviteUses, 1)
        h.vm.inviteUsesText = "1000001"
        XCTAssertEqual(h.vm.inviteUses, 1_000_000)
        h.vm.inviteUsesText = "1"
        XCTAssertEqual(h.vm.inviteUses, 1)

        h.vm.inviteUsesText = "1000000"
        h.api.vouchResult = .success(VouchResult(code: "big", path: "/v/big", expiresAt: 42, uses: 1_000_000, power: 0))
        h.vm.makeInvite()
        let second = await waitUntil { h.api.vouchUsesCalls.count == 2 }
        XCTAssertTrue(second)
        XCTAssertEqual(h.api.vouchUsesCalls.last, 1_000_000)
        XCTAssertEqual(h.vm.inviteLinkUses, 1_000_000)
        XCTAssertEqual(h.vm.inviteUsesLabel, "Good for 1000000 uses")
    }

    func testPowerAndRankUseServerValuesWithFallback() async {
        let serverHuman = makeHuman(status: .proven, standing: 25, power: 4, vouchStake: 25, rank: 3, players: 128)
        let h = makeChat(human: serverHuman)
        await h.vm.start()
        XCTAssertEqual(h.vm.power, 4)
        XCTAssertEqual(h.vm.rankText, "#3 of 128")
        h.recorder.sockets[0].emit(readyFrame(human: serverHuman))
        XCTAssertEqual(h.vm.power, 4)
        XCTAssertEqual(h.vm.rankText, "#3 of 128")

        let fallbackHuman = makeHuman(status: .proven, standing: 60)
        let f = makeChat(human: fallbackHuman)
        await f.vm.start()
        XCTAssertEqual(f.vm.power, 2)
        XCTAssertNil(f.vm.rankText)
    }

    func testPollingRefreshesStandingPowerAndRank() async {
        let api = FakeAPI()
        api.meResult = .success(makeHuman(status: .proven, standing: 25, power: 1, rank: 3, players: 128))
        let model = AppModel(api: api, passkeys: FakePasskeys())
        let recorder = SocketRecorder()
        let vm = ChatViewModel(
            model: model,
            socketFactory: recorder.factory(),
            reconnectDelayNs: 0,
            pollIntervalNs: 20_000_000
        )
        await vm.start()
        defer { vm.leave() }
        api.meResult = .success(makeHuman(status: .proven, standing: 50, power: 2, rank: 2, players: 130))
        let done = await waitUntil(timeout: 2.0) {
            vm.standing == 50 && vm.power == 2 && vm.rankText == "#2 of 130"
        }
        XCTAssertTrue(done)
    }

    func testAdvancedLoadRefetchesProvenNullForkOnceAndNeverNoneYet() async {
        let h = makeChat(human: makeHuman(status: .proven))
        h.api.advancedResults = [
            .success(AdvancedInfo(fork: nil, humanStatus: .proven)),
            .success(AdvancedInfo(
                fork: ForkInfo(commitment: "abc123", status: "active"),
                humanStatus: .proven
            )),
        ]
        await h.vm.loadAdvanced()
        XCTAssertEqual(h.api.calls.filter { $0 == "advanced" }.count, 2)
        XCTAssertEqual(h.vm.advancedForkText, "active abc123")
        XCTAssertFalse(h.vm.advancedForkText.lowercased().contains("none yet"))

        let once = makeChat(human: makeHuman(status: .proven))
        once.api.advancedResults = [
            .success(AdvancedInfo(fork: nil, humanStatus: .proven)),
            .success(AdvancedInfo(fork: nil, humanStatus: .proven)),
        ]
        await once.vm.loadAdvanced()
        XCTAssertEqual(once.api.calls.filter { $0 == "advanced" }.count, 2)
        XCTAssertEqual(once.vm.advancedForkText, "Minted")
        XCTAssertFalse(once.vm.advancedForkText.lowercased().contains("none yet"))

        let probation = makeChat(human: makeHuman(status: .probation))
        probation.api.advancedResult = .success(AdvancedInfo(fork: nil, humanStatus: .probation))
        await probation.vm.loadAdvanced()
        XCTAssertEqual(probation.vm.advancedForkText, "Minted when proven")
    }
}
