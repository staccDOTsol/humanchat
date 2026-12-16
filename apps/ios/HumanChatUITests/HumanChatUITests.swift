import XCTest

/// End-to-end UI tests driven against `Tools/mock-server.mjs` (start it before running this target).
@MainActor
final class HumanChatUITests: XCTestCase {
    private let mockBase = ProcessInfo.processInfo.environment["HUMANCHAT_MOCK_BASE"] ?? "http://127.0.0.1:8791"
    private let forbidden = ["chain", "coin", "wallet", "mining", "miner", "token", "crypto", "hash", "block", "fork", "sol", "usdc", "gas", "balance", "$", "price"]

    override func setUpWithError() throws {
        continueAfterFailure = false
        resetMock()
    }

    // MARK: - Helpers

    private func resetMock() {
        guard let url = URL(string: "\(mockBase)/__reset") else { return }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 3
        let done = expectation(description: "mock reset")
        URLSession.shared.dataTask(with: request) { _, _, _ in done.fulfill() }.resume()
        wait(for: [done], timeout: 5)
    }

    private func launch(token: String? = nil) -> XCUIApplication {
        let app = XCUIApplication()
        if let token {
            app.launchEnvironment["HUMANCHAT_BASE_URL"] = mockBase
            app.launchEnvironment["HUMANCHAT_DEV_TOKEN"] = token
        } else {
            // Unreachable loopback port: the app has no stored session and lands immediately.
            app.launchEnvironment["HUMANCHAT_BASE_URL"] = "http://127.0.0.1:9"
        }
        app.launch()
        return app
    }

    private func attach(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func waitForLabel(
        _ element: XCUIElement,
        _ expected: String,
        timeout: TimeInterval = 15,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        let predicate = NSPredicate(format: "label == %@", expected)
        let exp = expectation(for: predicate, evaluatedWith: element)
        let result = XCTWaiter().wait(for: [exp], timeout: timeout)
        XCTAssertEqual(result, .completed, "label was '\(element.label)', expected '\(expected)'", file: file, line: line)
    }

    private func answer(_ app: XCUIApplication, _ text: String) {
        let field = app.textViews["interview-answer"]
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.tap()
        field.typeText(text)
        let send = app.buttons["interview-send-btn"]
        XCTAssertTrue(send.waitForExistence(timeout: 5))
        send.tap()
    }

    private func answerThreeQuestions(_ app: XCUIApplication) {
        let question = app.staticTexts["interview-question"]
        waitForLabel(question, "What did you eat today?", timeout: 20)
        answer(app, "I had rice and tea")
        waitForLabel(question, "What did you do this morning?", timeout: 20)
        answer(app, "I walked to the market")
        waitForLabel(question, "What would you cook for a friend?", timeout: 20)
        waitForLabel(app.buttons["interview-send-btn"], "Finish")
        answer(app, "I would cook noodles")
    }

    // MARK: - First screen, login, invite

    func testLandingFirstScreenHasNoProhibitedWords() {
        let app = launch()
        let line = app.staticTexts["landing-line"]
        XCTAssertTrue(line.waitForExistence(timeout: 15))
        XCTAssertEqual(line.label, "Humans chat with humans. Every human here was vouched for.")
        let button = app.buttons["landing-login-btn"]
        XCTAssertTrue(button.exists)
        XCTAssertEqual(button.label, "Sign in with a passkey")
        let proxyNote = app.staticTexts["ios-proxy-note"]
        XCTAssertTrue(proxyNote.exists, "landing screen is missing the proxy warning")
        XCTAssertEqual(proxyNote.label, "This website is a proxy, not ideal, convenience only. If you care, download the app.")
        let passkeyNote = app.staticTexts["landing-passkey-note"]
        XCTAssertTrue(passkeyNote.exists, "landing screen is missing the passkey note")
        XCTAssertEqual(passkeyNote.label, "A passkey proves a device and its owner's check, not a unique person.")
        attach("landing")

        let labels = app.staticTexts.allElementsBoundByIndex.map(\.label)
            + app.buttons.allElementsBoundByIndex.map(\.label)
            + app.otherElements.allElementsBoundByIndex.map(\.label)
        for label in labels where !label.isEmpty {
            let lower = label.lowercased()
            for word in forbidden {
                XCTAssertFalse(lower.contains(word), "first screen contains '\(word)' in '\(label)'")
            }
        }
    }

    func testLoginScreenAndBackToStart() {
        let app = launch()
        let signIn = app.buttons["landing-login-btn"]
        XCTAssertTrue(signIn.waitForExistence(timeout: 15))
        signIn.tap()

        let title = app.staticTexts["login-title"]
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        XCTAssertEqual(title.label, "Welcome back.")
        XCTAssertEqual(app.staticTexts["Use your passkey to sign in."].label, "Use your passkey to sign in.")
        let button = app.buttons["login-btn"]
        XCTAssertTrue(button.exists)
        XCTAssertEqual(button.label, "Continue with passkey")
        attach("login")

        let back = app.buttons["login-back"]
        XCTAssertEqual(back.label, "Back")
        back.tap()
        XCTAssertTrue(app.staticTexts["landing-line"].waitForExistence(timeout: 5))
    }

    func testInviteDeepLinkOpensJoinScreen() {
        let app = launch()
        XCTAssertTrue(app.staticTexts["landing-line"].waitForExistence(timeout: 15))
        XCUIDevice.shared.system.open(URL(string: "humanchat://v/INVITE123")!)
        let title = app.staticTexts["join-title"]
        XCTAssertTrue(title.waitForExistence(timeout: 10))
        XCTAssertEqual(title.label, "You were invited.")
        XCTAssertEqual(app.staticTexts["Create one passkey to start."].label, "Create one passkey to start.")
        let button = app.buttons["join-btn"]
        XCTAssertTrue(button.exists)
        XCTAssertEqual(button.label, "Create passkey")
        attach("join")
    }

    // MARK: - Chat

    func testChatSendFlagPresaleInviteNameAndLogout() {
        let app = launch(token: "proven")
        let name = app.staticTexts["chat-name"]
        XCTAssertTrue(name.waitForExistence(timeout: 20))
        waitForLabel(name, "Calm Otter 123")
        XCTAssertEqual(app.staticTexts["chat-standing"].label, "25")
        XCTAssertEqual(app.staticTexts["chat-room"].label, "lounge")
        XCTAssertTrue(app.staticTexts["hello from the lounge"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["every human here was vouched for"].exists)
        attach("chat-ready")

        // Streamed draft + send.
        let input = app.textViews["chat-input"]
        XCTAssertTrue(input.waitForExistence(timeout: 5))
        input.tap()
        input.typeText("hi there")
        let send = app.buttons["chat-send-btn"]
        XCTAssertTrue(send.isEnabled)
        send.tap()
        XCTAssertTrue(app.staticTexts["hi there"].waitForExistence(timeout: 10))
        let sendEnabled = expectation(for: NSPredicate(format: "isEnabled == true"), evaluatedWith: send)
        XCTAssertEqual(XCTWaiter().wait(for: [sendEnabled], timeout: 5), .completed)

        // Flag someone else's message.
        let flag = app.buttons["chat-flag-btn-1"]
        XCTAssertTrue(flag.waitForExistence(timeout: 5))
        flag.tap()
        waitForLabel(flag, "Flagged")
        XCTAssertFalse(flag.isEnabled)

        // Presale spot.
        let presale = app.buttons["chat-presale-btn"]
        XCTAssertTrue(presale.isEnabled)
        presale.tap()
        waitForLabel(app.staticTexts["chat-presale-state"], "1 spot held")
        waitForLabel(presale, "Release spot")
        XCTAssertEqual(app.staticTexts["chat-msg"].label, "1 spot held")

        // Invite link.
        let vouch = app.buttons["chat-vouch-btn"]
        vouch.tap()
        let link = app.staticTexts["chat-vouch-link"]
        XCTAssertTrue(link.waitForExistence(timeout: 10))
        XCTAssertTrue(link.label.hasSuffix("/v/demo-code"), "invite link was '\(link.label)'")
        XCTAssertEqual(app.staticTexts["Invite link"].label, "Invite link")
        attach("chat-link")

        // Pseudonym edit (once).
        app.buttons["chat-name-edit-btn"].tap()
        let nameField = app.textFields["chat-new-name"]
        XCTAssertTrue(nameField.waitForExistence(timeout: 5))
        nameField.tap()
        nameField.typeText("Brave Fox 321")
        app.buttons["chat-save-name-btn"].tap()
        waitForLabel(name, "Brave Fox 321")
        let editButton = app.buttons["chat-name-edit-btn"]
        waitForLabel(editButton, "Name set")
        XCTAssertFalse(editButton.isEnabled)
        attach("chat-after-actions")

        // Sign out returns to the landing screen.
        app.buttons["chat-logout-btn"].tap()
        XCTAssertTrue(app.staticTexts["landing-line"].waitForExistence(timeout: 10))
    }

    func testStaleSessionShowsVerifyAgain() {
        let app = launch(token: "stale")
        let name = app.staticTexts["chat-name"]
        XCTAssertTrue(name.waitForExistence(timeout: 20))
        let reauth = app.buttons["chat-reauth-btn"]
        XCTAssertTrue(reauth.waitForExistence(timeout: 5))
        XCTAssertEqual(reauth.label, "Verify again")
        XCTAssertEqual(app.staticTexts["chat-standing"].label, "25")
    }

    func testProbationDisablesInviteAndPresale() {
        let app = launch(token: "probation")
        let name = app.staticTexts["chat-name"]
        XCTAssertTrue(name.waitForExistence(timeout: 20))
        waitForLabel(name, "Amber Fox 042")
        XCTAssertEqual(app.staticTexts["chat-standing"].label, "0")
        let vouch = app.buttons["chat-vouch-btn"]
        let presale = app.buttons["chat-presale-btn"]
        XCTAssertTrue(vouch.exists)
        XCTAssertTrue(presale.exists)
        XCTAssertFalse(vouch.isEnabled)
        XCTAssertFalse(presale.isEnabled)
        XCTAssertFalse(app.buttons["chat-reauth-btn"].exists)
        XCTAssertFalse(app.buttons["nav-doors"].exists)
    }

    func testProvenDoorsIssuePassesAndPresale() {
        let app = launch(token: "proven")
        let name = app.staticTexts["chat-name"]
        XCTAssertTrue(name.waitForExistence(timeout: 20))
        waitForLabel(name, "Calm Otter 123")

        let doorsNav = app.buttons["nav-doors"]
        XCTAssertTrue(doorsNav.waitForExistence(timeout: 5))
        doorsNav.tap()

        XCTAssertTrue(app.descendants(matching: .any)["doors"].waitForExistence(timeout: 10))
        for id in ["ticket-zoo", "ticket-lping", "ticket-surebets", "ticket-hashfun-presale", "presale-reserve", "presale-cancel"] {
            XCTAssertTrue(app.buttons[id].exists, "missing \(id)")
        }
        XCTAssertEqual(app.staticTexts["presale-status"].label, "No spot held")
        attach("doors")

        for (id, ticket) in [
            ("ticket-zoo", "mock-pass-one"),
            ("ticket-lping", "mock-pass-two"),
            ("ticket-surebets", "mock-pass-three"),
            ("ticket-hashfun-presale", "mock-pass-four"),
        ] {
            app.buttons[id].tap()
            waitForLabel(app.staticTexts["ticket-output"], ticket, timeout: 5)
        }

        app.buttons["presale-reserve"].tap()
        waitForLabel(app.staticTexts["presale-status"], "1 spot held")
        app.buttons["presale-cancel"].tap()
        waitForLabel(app.staticTexts["presale-status"], "No spot held")

        let labels = app.staticTexts.allElementsBoundByIndex.map(\.label)
            + app.buttons.allElementsBoundByIndex.map(\.label)
            + app.otherElements.allElementsBoundByIndex.map(\.label)
        for label in labels where !label.isEmpty {
            let lower = label.lowercased()
            for word in forbidden {
                XCTAssertFalse(lower.contains(word), "doors screen contains '\(word)' in '\(label)'")
            }
        }
    }

    func testInviteUsesPowerAndRankVisible() {
        let app = launch(token: "proven")
        let name = app.staticTexts["chat-name"]
        XCTAssertTrue(name.waitForExistence(timeout: 20))
        waitForLabel(name, "Calm Otter 123")
        XCTAssertEqual(app.staticTexts["chat-standing"].label, "25")
        XCTAssertEqual(app.staticTexts["chat-power"].label, "1")
        XCTAssertEqual(app.staticTexts["chat-rank"].label, "#3 of 128")
        attach("chat-power-rank")

        let uses = app.textFields["invite-uses"]
        XCTAssertTrue(uses.waitForExistence(timeout: 5))
        XCTAssertEqual(uses.value as? String, "1")
        uses.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.5)).tap()
        uses.typeText(XCUIKeyboardKey.delete.rawValue)
        uses.typeText(XCUIKeyboardKey.delete.rawValue)
        uses.typeText("3")
        app.buttons["chat-vouch-btn"].tap()

        let link = app.staticTexts["chat-vouch-link"]
        XCTAssertTrue(link.waitForExistence(timeout: 10))
        let usesLabel = app.staticTexts["chat-vouch-uses"]
        XCTAssertTrue(usesLabel.waitForExistence(timeout: 5))
        XCTAssertEqual(usesLabel.label, "Good for 3 uses")
        attach("invite-uses")
    }

    func testFeedPostReplyRepostQuote() {
        let app = launch(token: "proven")
        let name = app.staticTexts["chat-name"]
        XCTAssertTrue(name.waitForExistence(timeout: 20))
        waitForLabel(name, "Calm Otter 123")
        app.buttons["open-feed"].tap()

        let field = app.textViews["feed-text"]
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["hello from the feed"].waitForExistence(timeout: 10))
        attach("feed-seeded")

        field.tap()
        field.typeText("ui feed post")
        let postButton = app.buttons["feed-post"]
        XCTAssertTrue(postButton.waitForExistence(timeout: 5))
        postButton.tap()
        XCTAssertTrue(app.staticTexts["ui feed post"].waitForExistence(timeout: 10))

        // New top-level post is id 5 against the deterministic mock seed.
        app.staticTexts["feed-title"].tap()
        let replyButton = app.buttons["post-reply-5"]
        XCTAssertTrue(replyButton.waitForExistence(timeout: 10))
        replyButton.tap()
        let replyField = app.textFields["post-reply-input-5"]
        XCTAssertTrue(replyField.waitForExistence(timeout: 5))
        replyField.tap()
        replyField.typeText("ui reply")
        let replySend = app.buttons["post-reply-send-5"]
        XCTAssertTrue(replySend.waitForExistence(timeout: 5))
        replySend.tap()
        XCTAssertTrue(app.staticTexts["ui reply"].waitForExistence(timeout: 10))

        app.staticTexts["feed-title"].tap()
        let repostButton = app.buttons["post-repost-5"]
        XCTAssertTrue(repostButton.waitForExistence(timeout: 10))
        repostButton.tap()
        XCTAssertTrue(app.staticTexts["Calm Otter 123 reposted"].waitForExistence(timeout: 10))
        attach("feed-repost")

        let quoteButton = app.buttons["post-quote-7"]
        XCTAssertTrue(quoteButton.waitForExistence(timeout: 10))
        quoteButton.tap()
        XCTAssertTrue(app.buttons["feed-quote-cancel"].waitForExistence(timeout: 5))
        let composer = app.textViews["feed-text"]
        composer.tap()
        composer.typeText("ui quote")
        app.buttons["feed-post"].tap()
        XCTAssertTrue(app.staticTexts["ui quote"].waitForExistence(timeout: 10))
        attach("feed-quote")

        app.buttons["feed-back"].tap()
        XCTAssertTrue(app.staticTexts["chat-name"].waitForExistence(timeout: 10))
    }

    func testAdvancedForkShowsValueNotNoneYet() {
        let app = launch(token: "proven")
        let name = app.staticTexts["chat-name"]
        XCTAssertTrue(name.waitForExistence(timeout: 20))
        waitForLabel(name, "Calm Otter 123")

        let toggle = app.buttons["advanced-toggle"]
        XCTAssertTrue(toggle.waitForExistence(timeout: 5))
        toggle.tap()
        XCTAssertTrue(app.descendants(matching: .any)["advanced-panel"].waitForExistence(timeout: 5))

        let fork = app.staticTexts["advanced-fork"]
        XCTAssertTrue(fork.waitForExistence(timeout: 10))
        let hasCommitment = NSPredicate(format: "label CONTAINS %@", "active")
        let exp = expectation(for: hasCommitment, evaluatedWith: fork)
        XCTAssertEqual(XCTWaiter().wait(for: [exp], timeout: 10), .completed, "fork label was '\(fork.label)'")
        XCTAssertFalse(fork.label.isEmpty)
        XCTAssertFalse(fork.label.lowercased().contains("none yet"))
        XCTAssertTrue(app.staticTexts["Fork"].exists)
        XCTAssertTrue(app.staticTexts["Balance"].exists)
        XCTAssertTrue(app.staticTexts["Vouches"].exists)
        XCTAssertTrue(app.staticTexts["Slashes"].exists)
        attach("advanced-panel")
    }

    // MARK: - Interview and dispute

    func testInterviewAdmitsToChat() {
        let app = launch(token: "applicant")
        let question = app.staticTexts["interview-question"]
        XCTAssertTrue(question.waitForExistence(timeout: 20))
        waitForLabel(question, "What did you eat today?")
        XCTAssertEqual(app.staticTexts["interview-step"].label, "1 / 3")
        XCTAssertTrue(app.staticTexts["interview-timer"].exists)
        XCTAssertEqual(app.staticTexts["interview-status"].label, "Type your answer.")
        attach("interview-question")
        answer(app, "I had rice and tea")

        waitForLabel(question, "What did you do this morning?", timeout: 20)
        XCTAssertEqual(app.staticTexts["interview-step"].label, "2 / 3")
        answer(app, "I walked to the market")

        waitForLabel(question, "What would you cook for a friend?", timeout: 20)
        XCTAssertEqual(app.staticTexts["interview-step"].label, "3 / 3")
        waitForLabel(app.buttons["interview-send-btn"], "Finish")
        answer(app, "I would cook noodles")

        let name = app.staticTexts["chat-name"]
        XCTAssertTrue(name.waitForExistence(timeout: 25))
        waitForLabel(name, "Quiet Heron 210")
        XCTAssertEqual(app.staticTexts["chat-standing"].label, "0")
        XCTAssertFalse(app.buttons["chat-vouch-btn"].isEnabled)
    }

    func testInterviewBusyShowsRetryThenAdmits() {
        let app = launch(token: "interview-busy")
        let question = app.staticTexts["interview-question"]
        XCTAssertTrue(question.waitForExistence(timeout: 20))
        answerThreeQuestions(app)

        let retry = app.buttons["interview-retry-btn"]
        XCTAssertTrue(retry.waitForExistence(timeout: 20))
        waitForLabel(app.staticTexts["interview-status"], "Provers are busy, try again")
        XCTAssertFalse(app.buttons["interview-send-btn"].exists)
        attach("interview-busy")

        retry.tap()
        answerThreeQuestions(app)

        let name = app.staticTexts["chat-name"]
        XCTAssertTrue(name.waitForExistence(timeout: 25))
        waitForLabel(name, "Quiet Heron 210")
    }

    func testDisputedShowsQuickCheck() {
        let app = launch(token: "disputed")
        let title = app.staticTexts["dispute-title"]
        XCTAssertTrue(title.waitForExistence(timeout: 20))
        XCTAssertEqual(title.label, "Quick check needed.")
        XCTAssertEqual(app.staticTexts["Confirm your passkey, then answer three short questions."].label, "Confirm your passkey, then answer three short questions.")
        let button = app.buttons["dispute-start-btn"]
        XCTAssertTrue(button.exists)
        XCTAssertEqual(button.label, "Start check")
        attach("dispute")
    }
}
