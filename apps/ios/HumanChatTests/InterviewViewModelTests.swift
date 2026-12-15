import XCTest
@testable import HumanChat

final class TestClock {
    var now = Date(timeIntervalSince1970: 1_767_225_300)
}

@MainActor
final class InterviewViewModelTests: XCTestCase {
    private struct Harness {
        let vm: InterviewViewModel
        let model: AppModel
        let api: FakeAPI
        let passkeys: FakePasskeys
        let recorder: SocketRecorder
        let clock: TestClock
    }

    private func makeInterview(human: Human, configure: (FakeAPI) -> Void = { _ in }) -> Harness {
        let api = FakeAPI()
        api.meResult = .success(human)
        configure(api)
        let passkeys = FakePasskeys()
        let model = AppModel(api: api, passkeys: passkeys)
        let recorder = SocketRecorder()
        let clock = TestClock()
        let vm = InterviewViewModel(
            model: model,
            socketFactory: recorder.factory(),
            usesTimer: false,
            clock: { clock.now }
        )
        return Harness(vm: vm, model: model, api: api, passkeys: passkeys, recorder: recorder, clock: clock)
    }

    private func applicant(activeInterviewId: String? = "iv1") -> Human {
        makeHuman(status: .applicant, standing: 0, activeInterviewId: activeInterviewId)
    }

    private func question(_ index: Int, _ text: String = "What did you eat today?") -> [String: Any] {
        ["type": "question", "index": index, "total": 3, "question": text, "startedAt": 1_767_225_300_000, "deadlineAt": 1_767_225_345_000]
    }

    // MARK: - Start

    func testStartWithoutSessionRoutesToLogin() async {
        let h = makeInterview(human: applicant(), configure: { $0.meResult = .failure(APIError(code: "auth", status: 401)) })
        await h.vm.start()
        XCTAssertEqual(h.model.screen, .login)
        XCTAssertTrue(h.recorder.sockets.isEmpty)
    }

    func testStartRoutesRemovedToGone() async {
        let h = makeInterview(human: makeHuman(status: .removed))
        await h.vm.start()
        XCTAssertEqual(h.model.screen, .gone)
    }

    func testStartRoutesDisputedWithoutFreshSessionToDispute() async {
        let h = makeInterview(human: makeHuman(status: .disputed, fresh: false, activeInterviewId: "iv1"))
        await h.vm.start()
        XCTAssertEqual(h.model.screen, .dispute)
        XCTAssertTrue(h.recorder.sockets.isEmpty)
    }

    func testStartRoutesProbationAndProvenToChat() async {
        let h = makeInterview(human: makeHuman(status: .proven))
        await h.vm.start()
        XCTAssertEqual(h.model.screen, .chat)
    }

    func testStartRateLimitedShowsCopyAndRetry() async {
        let h = makeInterview(human: applicant(activeInterviewId: nil), configure: {
            $0.interviewRetryResult = .failure(APIError(code: "rate_code", status: 429))
        })
        await h.vm.start()
        XCTAssertEqual(h.api.calls, ["me", "interviewRetry"])
        XCTAssertEqual(h.vm.status, "Too many tries. Wait a little.")
        XCTAssertTrue(h.vm.statusBad)
        XCTAssertTrue(h.vm.retryVisible)
        XCTAssertTrue(h.recorder.sockets.isEmpty)
    }

    func testStartConnectsForApplicantWithActiveInterview() async {
        let human = applicant(activeInterviewId: "iv1")
        let h = makeInterview(human: human)
        await h.vm.start()
        XCTAssertEqual(h.api.calls, ["me"])
        XCTAssertEqual(h.recorder.sockets.count, 1)
        let socket = h.recorder.sockets[0]
        XCTAssertTrue(socket.resumed)
        XCTAssertEqual(h.recorder.requests[0].url?.absoluteString, "wss://humanchat.fyi/ws?mode=interview")
        XCTAssertEqual(h.vm.question, "Get ready.")
        XCTAssertEqual(h.vm.status, "Starting...")
        XCTAssertEqual(h.vm.step, 1)
        XCTAssertEqual(h.vm.dots, [.pending, .pending, .pending])
        XCTAssertFalse(h.vm.inputEnabled)
        XCTAssertFalse(h.vm.sendEnabled)
        XCTAssertFalse(h.vm.retryVisible)
    }

    func testStartRetriesInterviewWhenNoActiveInterview() async {
        let h = makeInterview(human: applicant(activeInterviewId: nil), configure: { $0.interviewRetryResult = .success("iv2") })
        await h.vm.start()
        XCTAssertEqual(h.api.calls, ["me", "interviewRetry"])
        XCTAssertEqual(h.recorder.sockets.count, 1)
    }

    // MARK: - Question and timer

    func testQuestionStartsTimerAndEditor() async {
        let human = applicant()
        let h = makeInterview(human: human)
        await h.vm.start()
        let socket = h.recorder.sockets[0]

        socket.emit(question(0, "What did you eat today?"))
        XCTAssertEqual(h.vm.question, "What did you eat today?")
        XCTAssertEqual(h.vm.step, 1)
        XCTAssertEqual(h.vm.status, "Type your answer.")
        XCTAssertFalse(h.vm.statusBad)
        XCTAssertTrue(h.vm.inputEnabled)
        XCTAssertTrue(h.vm.sendEnabled)
        XCTAssertTrue(h.vm.sendVisible)
        XCTAssertEqual(h.vm.sendTitle, "Send answer")
        XCTAssertEqual(h.vm.timerSeconds, 45)
        XCTAssertEqual(h.vm.ringProgress, 1, accuracy: 0.0001)
        XCTAssertFalse(h.vm.retryVisible)
        XCTAssertEqual(h.vm.focusToken, 1)

        // 10 seconds pass.
        h.clock.now = h.clock.now.addingTimeInterval(10)
        h.vm.tick()
        XCTAssertEqual(h.vm.timerSeconds, 35)
        XCTAssertEqual(h.vm.ringProgress, 35.0 / 45.0, accuracy: 0.0001)

        // 12.2 more seconds pass -> 22.8 s remaining -> ceil 23.
        h.clock.now = h.clock.now.addingTimeInterval(12.2)
        h.vm.tick()
        XCTAssertEqual(h.vm.timerSeconds, 23)
    }

    func testQuestionTwoUsesFinishTitle() async {
        let h = makeInterview(human: applicant())
        await h.vm.start()
        let socket = h.recorder.sockets[0]
        socket.emit(question(2, "Last one?"))
        XCTAssertEqual(h.vm.step, 3)
        XCTAssertEqual(h.vm.sendTitle, "Finish")
    }

    func testTimerExpiryDisablesEditorAndShowsCopy() async {
        let h = makeInterview(human: applicant())
        await h.vm.start()
        let socket = h.recorder.sockets[0]
        socket.emit(question(0))
        h.clock.now = h.clock.now.addingTimeInterval(46)
        h.vm.tick()
        XCTAssertEqual(h.vm.timerSeconds, 0)
        XCTAssertEqual(h.vm.ringProgress, 0, accuracy: 0.0001)
        XCTAssertFalse(h.vm.inputEnabled)
        XCTAssertFalse(h.vm.sendEnabled)
        XCTAssertEqual(h.vm.status, "Time ran out.")
        XCTAssertFalse(h.vm.statusBad)
    }

    // MARK: - Editor and submit

    func testEmptyAnswerShowsCopy() async {
        let h = makeInterview(human: applicant())
        await h.vm.start()
        let socket = h.recorder.sockets[0]
        socket.emit(question(0))
        h.vm.userEdited("   ")
        let before = socket.sent.count
        h.vm.submit()
        XCTAssertEqual(h.vm.status, "Type an answer first.")
        XCTAssertTrue(h.vm.statusBad)
        XCTAssertEqual(socket.sent.count, before)
    }

    func testAnswerStreamsEditsAndSubmitSendsFinal() async {
        let h = makeInterview(human: applicant())
        await h.vm.start()
        let socket = h.recorder.sockets[0]
        socket.emit(question(0))

        h.vm.userEdited("I")
        h.vm.userEdited("I ate")
        h.vm.userEdited("I ate rice")
        let edits = socket.sentObjects
        XCTAssertEqual(edits.count, 3)
        XCTAssertEqual(edits[0]["type"] as? String, "edit")
        XCTAssertEqual(edits[0]["at"] as? Int, 0)
        XCTAssertEqual(edits[0]["ins"] as? String, "I")
        XCTAssertEqual(edits[1]["at"] as? Int, 1)
        XCTAssertEqual(edits[1]["ins"] as? String, " ate")
        XCTAssertEqual(edits[2]["at"] as? Int, 5)
        XCTAssertEqual(edits[2]["ins"] as? String, " rice")

        h.vm.submit()
        XCTAssertEqual(h.vm.status, "Sending...")
        XCTAssertFalse(h.vm.inputEnabled)
        XCTAssertFalse(h.vm.sendEnabled)
        let final = socket.sentObjects.last
        XCTAssertEqual(final?["type"] as? String, "final")
        XCTAssertEqual(final?["text"] as? String, "I ate rice")

        // The timer is stopped while scoring; further ticks do nothing.
        let seconds = h.vm.timerSeconds
        h.clock.now = h.clock.now.addingTimeInterval(50)
        h.vm.tick()
        XCTAssertEqual(h.vm.timerSeconds, seconds)
    }

    func testPasteBlockedShowsCopy() {
        let h = makeInterview(human: applicant())
        h.vm.pasteBlocked()
        XCTAssertEqual(h.vm.status, "Paste is off. Type it.")
        XCTAssertTrue(h.vm.statusBad)
    }

    func testEditorErrorCopy() async {
        let h = makeInterview(human: applicant())
        await h.vm.start()
        let socket = h.recorder.sockets[0]
        socket.emit(question(0))
        socket.emit(["type": "error", "code": "paste"])
        XCTAssertEqual(h.vm.status, "Paste is off. Type it.")
        socket.emit(["type": "error", "code": "length"])
        XCTAssertEqual(h.vm.status, "That answer is too long.")
        socket.emit(["type": "error", "code": "edit"])
        XCTAssertEqual(h.vm.status, "One moment, try typing again.")
        socket.emit(["type": "error", "code": "typing"])
        XCTAssertEqual(h.vm.status, "Type it yourself, a little slower.")
        socket.emit(["type": "error", "code": "fresh_required"])
        XCTAssertEqual(h.vm.status, "Verify your passkey to keep sending.")
        XCTAssertTrue(h.vm.statusBad)
    }

    // MARK: - Scoring and done

    func testScoringProverDotsAndAdmittedRoutesToChat() async {
        let h = makeInterview(human: applicant())
        await h.vm.start()
        let socket = h.recorder.sockets[0]
        socket.emit(question(0))
        h.vm.userEdited("I ate rice")
        h.vm.submit()

        socket.emit(["type": "scoring"])
        XCTAssertEqual(h.vm.status, "Checking your answers.")
        XCTAssertFalse(h.vm.inputEnabled)
        XCTAssertFalse(h.vm.sendEnabled)
        XCTAssertEqual(h.vm.dots, [.pending, .pending, .pending])

        socket.emit(["type": "prover", "index": 1, "state": "green"])
        socket.emit(["type": "prover", "index": 0, "state": "red"])
        XCTAssertEqual(h.vm.dots, [.red, .green, .pending])
        socket.emit(["type": "prover", "index": 2, "state": "green"])
        XCTAssertEqual(h.vm.dots, [.red, .green, .green])

        socket.emit(["type": "done", "admitted": true, "status": "probation", "cleared": false])
        XCTAssertEqual(h.vm.status, "You are in.")
        XCTAssertEqual(h.model.screen, .chat)
    }

    func testAdmittedDisputedWithoutClearedRoutesToDispute() async {
        let h = makeInterview(human: applicant())
        await h.vm.start()
        let socket = h.recorder.sockets[0]
        socket.emit(question(0))
        socket.emit(["type": "done", "admitted": true, "status": "disputed", "cleared": false])
        XCTAssertEqual(h.model.screen, .dispute)
    }

    func testAdmittedClearedRoutesToChat() async {
        let h = makeInterview(human: applicant())
        await h.vm.start()
        let socket = h.recorder.sockets[0]
        socket.emit(question(0))
        socket.emit(["type": "done", "admitted": true, "status": "proven", "cleared": true])
        XCTAssertEqual(h.model.screen, .chat)
    }

    func testNotAdmittedReasonsShowCopyAndRetry() async {
        let cases: [(String, String)] = [
            ("busy", "Provers are busy, try again"),
            ("typing", "Type your answer in your own words."),
            ("timeout", "Time ran out."),
            ("score", "We could not confirm this time."),
        ]
        for (reason, expected) in cases {
            let h = makeInterview(human: applicant())
            await h.vm.start()
            let socket = h.recorder.sockets[0]
            socket.emit(question(0))
            socket.emit(["type": "done", "admitted": false, "reason": reason, "busy": reason == "busy"])
            XCTAssertEqual(h.vm.status, expected, "reason \(reason)")
            XCTAssertTrue(h.vm.statusBad)
            XCTAssertTrue(h.vm.retryVisible)
            XCTAssertFalse(h.vm.sendVisible)
            XCTAssertFalse(h.vm.inputEnabled)
            XCTAssertFalse(h.vm.sendEnabled)
            XCTAssertEqual(h.recorder.sockets.count, 1)
        }
    }

    func testRetryAfterBusyReconnectsAndResetsEditor() async {
        let human = applicant(activeInterviewId: "iv1")
        let h = makeInterview(human: human)
        await h.vm.start()
        let socket = h.recorder.sockets[0]
        socket.emit(question(0))
        socket.emit(["type": "done", "admitted": false, "reason": "busy", "busy": true])
        XCTAssertTrue(h.vm.retryVisible)

        // The server closed the failed interview; the human now has no active interview.
        h.api.meResult = .success(applicant(activeInterviewId: nil))
        h.api.interviewRetryResult = .success("iv2")
        h.vm.retry()
        let reconnected = await waitUntil { h.recorder.sockets.count == 2 }
        XCTAssertTrue(reconnected)
        XCTAssertTrue(h.api.calls.contains("interviewRetry"))
        XCTAssertFalse(h.vm.retryVisible)
        XCTAssertEqual(h.recorder.sockets[1].resumed, true)

        // Previous socket callbacks are ignored.
        h.recorder.sockets[0].emit(["type": "done", "admitted": false, "reason": "bogus"])
        XCTAssertNotEqual(h.vm.status, "We could not confirm this time.")

        h.recorder.sockets[1].emit(question(0, "New question?"))
        XCTAssertEqual(h.vm.question, "New question?")
        XCTAssertEqual(h.vm.status, "Type your answer.")
        XCTAssertTrue(h.vm.inputEnabled)
        XCTAssertTrue(h.vm.sendEnabled)
        XCTAssertTrue(h.vm.sendVisible)
        XCTAssertTrue(h.vm.retryVisible == false)
    }

    func testRetryRoutesDisputedToDispute() async {
        let h = makeInterview(human: applicant())
        await h.vm.start()
        h.api.meResult = .success(makeHuman(status: .disputed))
        h.vm.retry()
        let routed = await waitUntil { h.model.screen == .dispute }
        XCTAssertTrue(routed)
        XCTAssertEqual(h.recorder.sockets.count, 1)
    }

    func testRetryRateLimitedShowsCopyAndRetryAgain() async {
        let h = makeInterview(human: applicant())
        await h.vm.start()
        let socket = h.recorder.sockets[0]
        socket.emit(question(0))
        socket.emit(["type": "done", "admitted": false, "reason": "busy", "busy": true])
        h.api.meResult = .success(applicant(activeInterviewId: nil))
        h.api.interviewRetryResult = .failure(APIError(code: "rate_code", status: 429))
        h.vm.retry()
        let shown = await waitUntil { h.vm.status == "Too many tries. Wait a little." && h.vm.retryVisible }
        XCTAssertTrue(shown)
        XCTAssertEqual(h.recorder.sockets.count, 1)
    }

    func testLeaveCancelsSocketAndStopsTimer() async {
        let h = makeInterview(human: applicant())
        await h.vm.start()
        let socket = h.recorder.sockets[0]
        socket.emit(question(0))
        h.vm.leave()
        XCTAssertTrue(socket.cancelled)
        h.clock.now = h.clock.now.addingTimeInterval(50)
        h.vm.tick()
        XCTAssertEqual(h.vm.timerSeconds, 45)
    }
}
