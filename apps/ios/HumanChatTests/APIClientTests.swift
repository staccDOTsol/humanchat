import XCTest
@testable import HumanChat

final class APIClientTests: XCTestCase {
    override func tearDown() {
        MockURLProtocol.handler = nil
        MockURLProtocol.lastRequest = nil
        MockURLProtocol.lastBody = nil
        super.tearDown()
    }

    private func makeClient(token: String? = nil, baseURL: String = "https://humanchat.fyi") -> (APIClient, InMemoryTokenStore) {
        let store = InMemoryTokenStore(token: token)
        let client = APIClient(baseURL: URL(string: baseURL)!, tokenStore: store, session: makeMockSession())
        return (client, store)
    }

    private func requestBody() throws -> [String: Any] {
        let data = try XCTUnwrap(MockURLProtocol.lastBody)
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    func testMeSendsOriginGateHeadersAndCookie() async throws {
        MockURLProtocol.handler = { _, _ in
            jsonResponse(200, body: "{\"ok\":true,\"human\":\(sampleHumanJSON)}")
        }
        let (client, _) = makeClient(token: "abc")
        let human = try await client.me()
        XCTAssertEqual(human, makeHuman())

        let request = try XCTUnwrap(MockURLProtocol.lastRequest)
        XCTAssertEqual(request.httpMethod, "GET")
        XCTAssertEqual(request.url?.absoluteString, "https://humanchat.fyi/api/me")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Origin"), "https://humanchat.fyi")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Sec-Fetch-Site"), "same-origin")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), "__Host-hc=abc")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Accept"), "application/json")
    }

    func testMeClearsTokenOn401() async {
        MockURLProtocol.handler = { _, _ in jsonResponse(401, body: #"{"ok":false,"error":"auth"}"#) }
        let (client, store) = makeClient(token: "abc")
        do {
            _ = try await client.me()
            XCTFail("expected throw")
        } catch {
            XCTAssertEqual(error as? APIError, APIError(code: "auth", status: 401))
        }
        XCTAssertNil(store.token)
    }

    func testTransportFailureMapsToTransportError() async {
        MockURLProtocol.handler = { _, _ in throw URLError(.notConnectedToInternet) }
        let (client, _) = makeClient()
        do {
            _ = try await client.me()
            XCTFail("expected throw")
        } catch {
            XCTAssertTrue(error is TransportError)
            XCTAssertEqual(ErrorCopy.message(for: error), "Could not connect. Try again.")
        }
    }

    func testErrorBodyBecomesAPIError() async {
        MockURLProtocol.handler = { _, _ in jsonResponse(409, body: #"{"ok":false,"error":"live_code"}"#) }
        let (client, _) = makeClient(token: "abc")
        do {
            _ = try await client.vouch()
            XCTFail("expected throw")
        } catch {
            XCTAssertEqual(error as? APIError, APIError(code: "live_code", status: 409))
        }
    }

    func testMalformedSuccessBodyBecomesServerError() async {
        MockURLProtocol.handler = { _, _ in jsonResponse(200, body: "not json") }
        let (client, _) = makeClient(token: "abc")
        do {
            _ = try await client.me()
            XCTFail("expected throw")
        } catch {
            XCTAssertEqual(error as? APIError, APIError(code: "server", status: 200))
        }
    }

    func testLoginVerifyStoresCookieAndSendsWebAuthnPayload() async throws {
        MockURLProtocol.handler = { _, _ in
            jsonResponse(
                200,
                body: "{\"ok\":true,\"human\":\(sampleHumanJSON)}",
                headers: ["Set-Cookie": "__Host-hc=tok123; Max-Age=43200; Path=/; HttpOnly; Secure; SameSite=Strict"]
            )
        }
        let (client, store) = makeClient()
        let human = try await client.loginVerify(response: sampleAssertionPayload)
        XCTAssertEqual(store.token, "tok123")
        XCTAssertEqual(human.id, "h1")

        let request = try XCTUnwrap(MockURLProtocol.lastRequest)
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.url?.absoluteString, "https://humanchat.fyi/api/login/verify")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Origin"), "https://humanchat.fyi")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Sec-Fetch-Site"), "same-origin")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
        XCTAssertNil(request.value(forHTTPHeaderField: "Cookie"))

        let body = try requestBody()
        let response = try XCTUnwrap(body["response"] as? [String: Any])
        XCTAssertEqual(response["id"] as? String, "cred-id")
        XCTAssertEqual(response["rawId"] as? String, "cred-id")
        XCTAssertEqual(response["type"] as? String, "public-key")
        XCTAssertEqual(response["authenticatorAttachment"] as? String, "platform")
        let extensions = try XCTUnwrap(response["clientExtensionResults"] as? [String: Any])
        XCTAssertTrue(extensions.isEmpty)
        let inner = try XCTUnwrap(response["response"] as? [String: Any])
        XCTAssertEqual(inner["clientDataJSON"] as? String, "Y2xpZW50")
        XCTAssertEqual(inner["authenticatorData"] as? String, "YXV0aA")
        XCTAssertEqual(inner["signature"] as? String, "c2ln")
        XCTAssertEqual(inner["userHandle"] as? String, "dXNlcg")
    }

    func testRegisterStoresCookieAndParsesResult() async throws {
        MockURLProtocol.handler = { _, _ in
            jsonResponse(
                200,
                body: #"{"ok":true,"status":"applicant","interviewId":"iv1"}"#,
                headers: ["Set-Cookie": "__Host-hc=regtok; Max-Age=43200; Path=/; HttpOnly; Secure; SameSite=Strict"]
            )
        }
        let (client, store) = makeClient()
        let result = try await client.register(response: sampleRegistrationPayload)
        XCTAssertEqual(store.token, "regtok")
        XCTAssertEqual(result, RegisterResult(status: .applicant, interviewId: "iv1"))

        let request = try XCTUnwrap(MockURLProtocol.lastRequest)
        XCTAssertEqual(request.url?.absoluteString, "https://humanchat.fyi/api/register")
        let body = try requestBody()
        let response = try XCTUnwrap(body["response"] as? [String: Any])
        let inner = try XCTUnwrap(response["response"] as? [String: Any])
        XCTAssertEqual(inner["attestationObject"] as? String, "YXR0ZXN0")
        XCTAssertEqual(inner["transports"] as? [String], ["internal", "hybrid"])
    }

    func testLogoutClearsTokenOnSuccessAndOnError() async throws {
        MockURLProtocol.handler = { _, _ in
            jsonResponse(200, body: #"{"ok":true}"#, headers: ["Set-Cookie": "__Host-hc=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict"])
        }
        let (client, store) = makeClient(token: "abc")
        try await client.logout()
        XCTAssertNil(store.token)

        MockURLProtocol.handler = { _, _ in jsonResponse(401, body: #"{"ok":false,"error":"auth"}"#) }
        store.token = "still-there"
        _ = try? await client.logout()
        XCTAssertNil(store.token)
    }

    func testEndpointDecoding() async throws {
        MockURLProtocol.handler = { request, _ in
            let path = request.url?.path ?? ""
            switch path {
            case "/api/join/options":
                return jsonResponse(200, body: #"{"ok":true,"options":{"challenge":"Y2hhbGxlbmdl","rp":{"id":"humanchat.fyi","name":"humanchat"},"user":{"id":"dXNlcg","name":"Calm Otter 123","displayName":"Calm Otter 123"},"timeout":300000,"excludeCredentials":[],"authenticatorSelection":{"residentKey":"preferred","userVerification":"required"},"pubKeyCredParams":[{"alg":-7,"type":"public-key"}],"attestation":"none"}}"#)
            case "/api/login/options":
                return jsonResponse(200, body: #"{"ok":true,"options":{"challenge":"bG9naW4","rpId":"humanchat.fyi","timeout":300000,"allowCredentials":[],"userVerification":"required"}}"#)
            case "/api/reauth/options":
                return jsonResponse(200, body: #"{"ok":true,"options":{"challenge":"cmVhdXRo","rpId":"humanchat.fyi","timeout":300000,"allowCredentials":[{"id":"Y3JlZA","type":"public-key","transports":["internal","hybrid"]}],"userVerification":"required"}}"#)
            case "/api/reauth/verify":
                return jsonResponse(200, body: #"{"ok":true,"freshUntil":1767225600000}"#)
            case "/api/interview/retry":
                return jsonResponse(200, body: #"{"ok":true,"interviewId":"iv9"}"#)
            case "/api/dispute/start":
                return jsonResponse(200, body: #"{"ok":true,"interviewId":"iv10"}"#)
            case "/api/name":
                return jsonResponse(200, body: #"{"ok":true,"name":"Brave Fox 321"}"#)
            case "/api/vouch":
                return jsonResponse(200, body: #"{"ok":true,"code":"c0de","path":"/v/c0de","expiresAt":1767312000000}"#)
            case "/api/flag":
                return jsonResponse(200, body: #"{"ok":true,"disputeId":"d1"}"#)
            case "/api/presale/reserve":
                return jsonResponse(200, body: #"{"ok":true,"held":true}"#)
            case "/api/presale/cancel":
                return jsonResponse(200, body: #"{"ok":true,"held":false}"#)
            case "/api/ticket":
                return jsonResponse(200, body: #"{"ok":true,"ticket":"hdr.pay.sig","audience":"zoo","expiresAt":1767225660000}"#)
            default:
                return jsonResponse(404, body: #"{"ok":false,"error":"not_found"}"#)
            }
        }

        let (client, _) = makeClient(token: "abc")

        let join = try await client.joinOptions(code: "invite-code")
        XCTAssertEqual(join.challenge, "Y2hhbGxlbmdl")
        XCTAssertEqual(join.user.name, "Calm Otter 123")
        XCTAssertEqual(join.user.id, "dXNlcg")
        XCTAssertEqual(join.rp?.id, "humanchat.fyi")
        XCTAssertEqual(join.excludeCredentials, [])
        var body = try requestBody()
        XCTAssertEqual(body["code"] as? String, "invite-code")

        let login = try await client.loginOptions()
        XCTAssertEqual(login.challenge, "bG9naW4")
        XCTAssertEqual(login.allowCredentials, [])
        body = try requestBody()
        XCTAssertTrue(body.isEmpty)

        let reauth = try await client.reauthOptions()
        XCTAssertEqual(reauth.allowCredentials?.first?.id, "Y3JlZA")
        let freshUntil = try await client.reauthVerify(response: sampleAssertionPayload)
        XCTAssertEqual(freshUntil, 1767225600000)
        let retriedId = try await client.interviewRetry()
        XCTAssertEqual(retriedId, "iv9")
        let disputeId = try await client.disputeStart()
        XCTAssertEqual(disputeId, "iv10")
        let savedName = try await client.updateName("Brave Fox 321")
        XCTAssertEqual(savedName, "Brave Fox 321")
        body = try requestBody()
        XCTAssertEqual(body["name"] as? String, "Brave Fox 321")

        let vouch = try await client.vouch()
        XCTAssertEqual(vouch, VouchResult(code: "c0de", path: "/v/c0de", expiresAt: 1767312000000))

        try await client.flag(targetId: "h2")
        body = try requestBody()
        XCTAssertEqual(body["targetId"] as? String, "h2")

        let reserved = try await client.presaleReserve()
        XCTAssertEqual(reserved, true)
        let cancelled = try await client.presaleCancel()
        XCTAssertEqual(cancelled, false)

        let ticket = try await client.ticket(audience: "zoo")
        XCTAssertEqual(ticket, "hdr.pay.sig")
        body = try requestBody()
        XCTAssertEqual(body["audience"] as? String, "zoo")
    }

    func testTicketPostsAudienceAndReturnsTicket() async throws {
        MockURLProtocol.handler = { _, _ in
            jsonResponse(200, body: #"{"ok":true,"ticket":"hdr.pay.sig","audience":"hashfun-presale","expiresAt":1767225660000}"#)
        }
        let (client, _) = makeClient(token: "abc")
        let ticket = try await client.ticket(audience: "hashfun-presale")
        XCTAssertEqual(ticket, "hdr.pay.sig")
        let request = try XCTUnwrap(MockURLProtocol.lastRequest)
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.url?.absoluteString, "https://humanchat.fyi/api/ticket")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Origin"), "https://humanchat.fyi")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Sec-Fetch-Site"), "same-origin")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), "__Host-hc=abc")
        let body = try requestBody()
        XCTAssertEqual(body["audience"] as? String, "hashfun-presale")
    }

    func testTicketRejectsEmptyTicketAndSurfacesProvenOnlyError() async {
        MockURLProtocol.handler = { _, _ in jsonResponse(200, body: #"{"ok":true,"ticket":""}"#) }
        let (client, _) = makeClient(token: "abc")
        do {
            _ = try await client.ticket(audience: "zoo")
            XCTFail("expected throw")
        } catch {
            XCTAssertEqual(error as? APIError, APIError(code: "server", status: 200))
        }

        MockURLProtocol.handler = { _, _ in jsonResponse(403, body: #"{"ok":false,"error":"proven_only"}"#) }
        do {
            _ = try await client.ticket(audience: "zoo")
            XCTFail("expected throw")
        } catch {
            XCTAssertEqual(error as? APIError, APIError(code: "proven_only", status: 403))
        }
    }

    func testPresaleReserveAndCancel() async throws {
        MockURLProtocol.handler = { request, _ in
            if request.url?.path == "/api/presale/reserve" {
                return jsonResponse(200, body: #"{"ok":true,"held":true}"#)
            }
            return jsonResponse(200, body: #"{"ok":true,"held":false}"#)
        }
        let (client, _) = makeClient(token: "abc")
        let reserved = try await client.presaleReserve()
        XCTAssertEqual(reserved, true)
        let cancelled = try await client.presaleCancel()
        XCTAssertEqual(cancelled, false)
    }

    func testWebSocketRequestChat() throws {
        let (client, _) = makeClient(token: "abc")
        let request = try client.webSocketRequest(mode: "chat", interviewId: nil)
        XCTAssertEqual(request.url?.absoluteString, "wss://humanchat.fyi/ws?mode=chat")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Origin"), "https://humanchat.fyi")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Sec-Fetch-Site"), "same-origin")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), "__Host-hc=abc")
    }

    func testWebSocketRequestInterviewWithIDAndLocalOrigin() throws {
        let (client, _) = makeClient(token: nil, baseURL: "http://127.0.0.1:8787")
        XCTAssertEqual(client.origin, "http://127.0.0.1:8787")
        let request = try client.webSocketRequest(mode: "interview", interviewId: "iv 1")
        XCTAssertEqual(request.url?.absoluteString, "ws://127.0.0.1:8787/ws?mode=interview&id=iv%201")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Origin"), "http://127.0.0.1:8787")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Sec-Fetch-Site"), "same-origin")
        XCTAssertNil(request.value(forHTTPHeaderField: "Cookie"))
    }

    func testOriginFormatting() {
        XCTAssertEqual(APIClient(baseURL: URL(string: "https://humanchat.fyi")!, tokenStore: InMemoryTokenStore()).origin, "https://humanchat.fyi")
        XCTAssertEqual(APIClient(baseURL: URL(string: "https://humanchat.fyi:443")!, tokenStore: InMemoryTokenStore()).origin, "https://humanchat.fyi")
        XCTAssertEqual(APIClient(baseURL: URL(string: "http://localhost:8787")!, tokenStore: InMemoryTokenStore()).origin, "http://localhost:8787")
        XCTAssertEqual(APIClient(baseURL: URL(string: "http://localhost:80")!, tokenStore: InMemoryTokenStore()).origin, "http://localhost")
    }

    func testKeychainTokenStoreRoundTrip() {
        let store = KeychainSessionTokenStore(service: "fyi.humanchat.app.tests", account: "roundtrip")
        store.token = nil
        XCTAssertNil(store.token)
        store.token = "token-one"
        XCTAssertEqual(store.token, "token-one")
        store.token = "token-two"
        XCTAssertEqual(store.token, "token-two")
        store.token = nil
        XCTAssertNil(store.token)
    }

    func testVouchSendsUsesAndParsesUsesAndPower() async throws {
        MockURLProtocol.handler = { _, _ in
            jsonResponse(200, body: #"{"ok":true,"code":"c0de","path":"/v/c0de","expiresAt":1767312000000,"uses":3,"power":2}"#)
        }
        let (client, _) = makeClient(token: "abc")
        let result = try await client.vouch(uses: 3)
        XCTAssertEqual(result, VouchResult(code: "c0de", path: "/v/c0de", expiresAt: 1767312000000, uses: 3, power: 2))
        let body = try requestBody()
        XCTAssertEqual(body["uses"] as? Int, 3)
    }

    func testMeDecodesPowerRankAndStake() async throws {
        MockURLProtocol.handler = { _, _ in
            let human = #"{"id":"h1","name":"Calm Otter 123","nameEdited":false,"status":"proven","standing":25,"freshUntil":9999999999000,"fresh":true,"presaleHeld":false,"frozen":false,"power":4,"vouchStake":25,"rank":3,"players":128}"#
            return jsonResponse(200, body: "{\"ok\":true,\"human\":\(human)}")
        }
        let (client, _) = makeClient(token: "abc")
        let human = try await client.me()
        XCTAssertEqual(human.power, 4)
        XCTAssertEqual(human.vouchStake, 25)
        XCTAssertEqual(human.rank, 3)
        XCTAssertEqual(human.players, 128)
    }

    func testFeedGetAndPost() async throws {
        MockURLProtocol.handler = { request, _ in
            if request.httpMethod == "GET" {
                let posts = #"[{"id":1,"author":"u1","name":"Brave Fox 321","text":"hi","at":1767225300000,"parts":[{"mime":"text/plain","content":"hi"}],"repostCount":0}]"#
                return jsonResponse(200, body: "{\"ok\":true,\"posts\":\(posts)}")
            }
            return jsonResponse(200, body: #"{"ok":true,"post":{"id":2,"author":"h1","name":"Calm Otter 123","parts":[{"mime":"text/plain","content":"hello"}],"parentId":1}}"#)
        }
        let (client, _) = makeClient(token: "abc")
        let posts = try await client.feed()
        XCTAssertEqual(posts.count, 1)
        XCTAssertEqual(posts[0].id, 1)
        XCTAssertEqual(posts[0].parts?.first?.content, "hi")

        let created = try await client.postFeed(
            text: "hello",
            parts: [PostPart(mime: "text/plain", content: "hello")],
            parentId: 1,
            repostOf: nil,
            quoteOf: nil
        )
        XCTAssertEqual(created.id, 2)
        XCTAssertEqual(created.parentId, 1)
        let request = try XCTUnwrap(MockURLProtocol.lastRequest)
        XCTAssertEqual(request.url?.absoluteString, "https://humanchat.fyi/api/feed")
        let body = try requestBody()
        XCTAssertEqual(body["text"] as? String, "hello")
        XCTAssertEqual(body["parentId"] as? Int, 1)
        let parts = try XCTUnwrap(body["parts"] as? [[String: Any]])
        XCTAssertEqual(parts.first?["mime"] as? String, "text/plain")
        XCTAssertEqual(parts.first?["content"] as? String, "hello")
    }

    func testAdvancedGetParsesForkAndSummaries() async throws {
        MockURLProtocol.handler = { _, _ in
            jsonResponse(200, body: #"{"ok":true,"fork":{"commitment":"abcdef","status":"active"},"balance":120,"vouches":{"created":2,"used":1,"unused":1,"expired":0},"slashes":{"count":0,"rows":[]},"humanStatus":"proven"}"#)
        }
        let (client, _) = makeClient(token: "abc")
        let info = try await client.advanced()
        XCTAssertEqual(info.fork?.status, "active")
        XCTAssertEqual(info.fork?.commitment, "abcdef")
        XCTAssertEqual(info.balance, "120")
        XCTAssertEqual(info.vouches.created, 2)
        XCTAssertEqual(info.slashes.count, 0)
        XCTAssertEqual(info.humanStatus, .proven)
        let request = try XCTUnwrap(MockURLProtocol.lastRequest)
        XCTAssertEqual(request.httpMethod, "GET")
        XCTAssertEqual(request.url?.path, "/api/advanced")
    }
}
