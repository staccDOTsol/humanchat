import Foundation
@testable import HumanChat

// MARK: - URLProtocol stub

final class MockURLProtocol: URLProtocol {
    static var handler: ((URLRequest, Data?) throws -> (HTTPURLResponse, Data))?
    static var lastRequest: URLRequest?
    static var lastBody: Data?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let body = Self.bodyData(of: request)
        MockURLProtocol.lastRequest = request
        MockURLProtocol.lastBody = body
        guard let handler = MockURLProtocol.handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        do {
            let (response, data) = try handler(request, body)
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}

    private static func bodyData(of request: URLRequest) -> Data? {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return nil }
        stream.open()
        defer { stream.close() }
        var data = Data()
        let bufferSize = 4096
        var buffer = [UInt8](repeating: 0, count: bufferSize)
        while stream.hasBytesAvailable {
            let read = stream.read(&buffer, maxLength: bufferSize)
            if read <= 0 { break }
            data.append(buffer, count: read)
        }
        return data.isEmpty ? nil : data
    }
}

func jsonResponse(_ status: Int, body: String, headers: [String: String] = [:], url: String = "https://humanchat.fyi/api/me") -> (HTTPURLResponse, Data) {
    var fields = headers
    fields["Content-Type"] = "application/json"
    let response = HTTPURLResponse(url: URL(string: url)!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: fields)!
    return (response, Data(body.utf8))
}

func makeMockSession() -> URLSession {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [MockURLProtocol.self]
    config.httpShouldSetCookies = false
    config.httpCookieStorage = nil
    config.httpCookieAcceptPolicy = .never
    return URLSession(configuration: config)
}

// MARK: - Fixtures

func makeHuman(
    id: String = "h1",
    name: String = "Calm Otter 123",
    nameEdited: Bool = false,
    status: HumanStatus = .proven,
    standing: Int = 25,
    fresh: Bool = true,
    presaleHeld: Bool = false,
    frozen: Bool = false,
    activeInterviewId: String? = nil,
    power: Int? = nil,
    vouchStake: Int? = nil,
    rank: Int? = nil,
    players: Int? = nil
) -> Human {
    Human(
        id: id,
        name: name,
        nameEdited: nameEdited,
        status: status,
        standing: standing,
        freshUntil: fresh ? 9_999_999_999_000 : 0,
        fresh: fresh,
        presaleHeld: presaleHeld,
        frozen: frozen,
        activeInterviewId: activeInterviewId,
        disputeDeadlineAt: nil,
        power: power,
        vouchStake: vouchStake,
        rank: rank,
        players: players
    )
}

let sampleHumanJSON = """
{"id":"h1","name":"Calm Otter 123","nameEdited":false,"status":"proven","standing":25,"freshUntil":9999999999000,"fresh":true,"presaleHeld":false,"frozen":false}
"""

let sampleRegistrationPayload = RegistrationPayload(
    id: "cred-id",
    rawId: "cred-id",
    type: "public-key",
    clientExtensionResults: [:],
    authenticatorAttachment: "platform",
    response: RegistrationPayload.Response(
        clientDataJSON: "Y2xpZW50",
        attestationObject: "YXR0ZXN0",
        transports: ["internal", "hybrid"]
    )
)

let sampleAssertionPayload = AuthenticationPayload(
    id: "cred-id",
    rawId: "cred-id",
    type: "public-key",
    clientExtensionResults: [:],
    authenticatorAttachment: "platform",
    response: AuthenticationPayload.Response(
        clientDataJSON: "Y2xpZW50",
        authenticatorData: "YXV0aA",
        signature: "c2ln",
        userHandle: "dXNlcg"
    )
)

// MARK: - Fake API

struct FeedPostCall: Equatable {
    let text: String?
    let parts: [PostPart]?
    let parentId: Int?
    let repostOf: Int?
    let quoteOf: Int?
}

@MainActor
final class FakeAPI: HumanChatAPI {
    var baseURL = URL(string: "https://humanchat.fyi")!
    var origin = "https://humanchat.fyi"
    var hasSession = true

    var meResult: Result<Human, Error> = .failure(APIError(code: "auth", status: 401))
    var joinOptionsResult: Result<RegistrationOptions, Error> = .failure(APIError(code: "server", status: 500))
    var registerResult: Result<RegisterResult, Error> = .failure(APIError(code: "server", status: 500))
    var loginOptionsResult: Result<AuthenticationOptions, Error> = .failure(APIError(code: "server", status: 500))
    var loginVerifyResult: Result<Human, Error> = .failure(APIError(code: "server", status: 500))
    var reauthOptionsResult: Result<AuthenticationOptions, Error> = .failure(APIError(code: "server", status: 500))
    var reauthVerifyResult: Result<Double, Error> = .failure(APIError(code: "server", status: 500))
    var interviewRetryResult: Result<String?, Error> = .success(nil)
    var disputeStartResult: Result<String?, Error> = .success(nil)
    var updateNameResult: Result<String, Error> = .failure(APIError(code: "server", status: 500))
    var vouchResult: Result<VouchResult, Error> = .failure(APIError(code: "server", status: 500))
    var flagResult: Result<Void, Error> = .success(())
    var presaleReserveResult: Result<Bool, Error> = .success(true)
    var presaleCancelResult: Result<Bool, Error> = .success(false)
    var ticketResult: Result<String, Error> = .failure(APIError(code: "server", status: 500))
    var feedResult: Result<[Post], Error> = .success([])
    var postFeedResult: Result<Post, Error> = .failure(APIError(code: "server", status: 500))
    var advancedResult: Result<AdvancedInfo, Error> = .failure(APIError(code: "server", status: 500))
    var advancedResults: [Result<AdvancedInfo, Error>] = []
    var logoutResult: Result<Void, Error> = .success(())

    private(set) var calls: [String] = []
    private(set) var flagTargets: [String] = []
    private(set) var ticketAudiences: [String] = []
    private(set) var vouchUsesCalls: [Int] = []
    private(set) var feedPostCalls: [FeedPostCall] = []
    private(set) var clearedSession = 0

    func me() async throws -> Human {
        calls.append("me")
        return try meResult.get()
    }

    func joinOptions(code: String) async throws -> RegistrationOptions {
        calls.append("joinOptions")
        return try joinOptionsResult.get()
    }

    func register(response: RegistrationPayload) async throws -> RegisterResult {
        calls.append("register")
        return try registerResult.get()
    }

    func loginOptions() async throws -> AuthenticationOptions {
        calls.append("loginOptions")
        return try loginOptionsResult.get()
    }

    func loginVerify(response: AuthenticationPayload) async throws -> Human {
        calls.append("loginVerify")
        return try loginVerifyResult.get()
    }

    func reauthOptions() async throws -> AuthenticationOptions {
        calls.append("reauthOptions")
        return try reauthOptionsResult.get()
    }

    func reauthVerify(response: AuthenticationPayload) async throws -> Double {
        calls.append("reauthVerify")
        return try reauthVerifyResult.get()
    }

    func interviewRetry() async throws -> String? {
        calls.append("interviewRetry")
        return try interviewRetryResult.get()
    }

    func disputeStart() async throws -> String? {
        calls.append("disputeStart")
        return try disputeStartResult.get()
    }

    func updateName(_ name: String) async throws -> String {
        calls.append("updateName")
        return try updateNameResult.get()
    }

    func vouch(uses: Int) async throws -> VouchResult {
        calls.append("vouch")
        vouchUsesCalls.append(uses)
        return try vouchResult.get()
    }

    func flag(targetId: String) async throws {
        calls.append("flag")
        flagTargets.append(targetId)
        try flagResult.get()
    }

    func presaleReserve() async throws -> Bool {
        calls.append("presaleReserve")
        return try presaleReserveResult.get()
    }

    func presaleCancel() async throws -> Bool {
        calls.append("presaleCancel")
        return try presaleCancelResult.get()
    }

    func ticket(audience: String) async throws -> String {
        calls.append("ticket")
        ticketAudiences.append(audience)
        return try ticketResult.get()
    }

    func feed() async throws -> [Post] {
        calls.append("feed")
        return try feedResult.get()
    }

    func postFeed(
        text: String?,
        parts: [PostPart]?,
        parentId: Int?,
        repostOf: Int?,
        quoteOf: Int?
    ) async throws -> Post {
        calls.append("postFeed")
        feedPostCalls.append(FeedPostCall(
            text: text,
            parts: parts,
            parentId: parentId,
            repostOf: repostOf,
            quoteOf: quoteOf
        ))
        return try postFeedResult.get()
    }

    func advanced() async throws -> AdvancedInfo {
        calls.append("advanced")
        if !advancedResults.isEmpty {
            return try advancedResults.removeFirst().get()
        }
        return try advancedResult.get()
    }

    func logout() async throws {
        calls.append("logout")
        try logoutResult.get()
    }

    func webSocketRequest(mode: String, interviewId: String?) throws -> URLRequest {
        var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)!
        components.scheme = baseURL.scheme == "http" ? "ws" : "wss"
        components.path = "/ws"
        var items = [URLQueryItem(name: "mode", value: mode)]
        if let interviewId { items.append(URLQueryItem(name: "id", value: interviewId)) }
        components.queryItems = items
        var request = URLRequest(url: components.url!)
        request.setValue(origin, forHTTPHeaderField: "Origin")
        request.setValue("same-origin", forHTTPHeaderField: "Sec-Fetch-Site")
        return request
    }

    func clearSession() {
        clearedSession += 1
    }
}

// MARK: - Fake passkeys

@MainActor
final class FakePasskeys: PasskeyProviding {
    var registerResult: Result<RegistrationPayload, Error> = .failure(PasskeyError.cancelled)
    var assertResult: Result<AuthenticationPayload, Error> = .failure(PasskeyError.cancelled)
    private(set) var registerCalls: [String] = []
    private(set) var assertCalls: [String] = []

    func register(
        challenge: String,
        userName: String,
        userID: String,
        excludeCredentials: [CredentialDescriptorJSON]
    ) async throws -> RegistrationPayload {
        registerCalls.append(challenge)
        return try registerResult.get()
    }

    func assert(
        challenge: String,
        allowedCredentials: [CredentialDescriptorJSON]
    ) async throws -> AuthenticationPayload {
        assertCalls.append(challenge)
        return try assertResult.get()
    }
}

// MARK: - Fake socket

@MainActor
final class FakeSocket: SocketConnection {
    var onText: ((String) -> Void)?
    var onClose: ((Int) -> Void)?
    private(set) var sent: [String] = []
    private(set) var resumed = false
    private(set) var cancelled = false

    func resume() { resumed = true }

    func send(_ text: String) { sent.append(text) }

    func cancel() { cancelled = true }

    func emit(_ json: String) { onText?(json) }

    func emit(_ object: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: object),
              let text = String(data: data, encoding: .utf8) else { return }
        onText?(text)
    }

    func close(_ code: Int) { onClose?(code) }

    var sentObjects: [[String: Any]] {
        sent.compactMap { text in
            guard let data = text.data(using: .utf8),
                  let value = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
            return value
        }
    }
}

@MainActor
final class SocketRecorder {
    var sockets: [FakeSocket] = []
    var requests: [URLRequest] = []

    func factory() -> SocketFactory {
        { [weak self] request in
            let socket = FakeSocket()
            self?.sockets.append(socket)
            self?.requests.append(request)
            return socket
        }
    }
}

// MARK: - Async helpers

@MainActor
func waitUntil(timeout: TimeInterval = 2.0, _ condition: () -> Bool) async -> Bool {
    let limit = Date().addingTimeInterval(timeout)
    while Date() < limit {
        if condition() { return true }
        try? await Task.sleep(nanoseconds: 5_000_000)
    }
    return condition()
}

@MainActor
func settle(_ rounds: Int = 6) async {
    for _ in 0..<rounds {
        await Task.yield()
        try? await Task.sleep(nanoseconds: 2_000_000)
    }
}
