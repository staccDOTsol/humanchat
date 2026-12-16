import Foundation

/// The surface of the humanchat Worker used by the app (`docs/API.md`).
protocol HumanChatAPI: AnyObject {
    var baseURL: URL { get }
    var origin: String { get }
    var hasSession: Bool { get }
    func me() async throws -> Human
    func joinOptions(code: String) async throws -> RegistrationOptions
    func register(response: RegistrationPayload) async throws -> RegisterResult
    func loginOptions() async throws -> AuthenticationOptions
    func loginVerify(response: AuthenticationPayload) async throws -> Human
    func reauthOptions() async throws -> AuthenticationOptions
    func reauthVerify(response: AuthenticationPayload) async throws -> Double
    func interviewRetry() async throws -> String?
    func disputeStart() async throws -> String?
    func updateName(_ name: String) async throws -> String
    func vouch(uses: Int) async throws -> VouchResult
    func flag(targetId: String) async throws
    func presaleReserve() async throws -> Bool
    func presaleCancel() async throws -> Bool
    func ticket(audience: String) async throws -> String
    func feed() async throws -> [Post]
    func postFeed(
        text: String?,
        parts: [PostPart]?,
        parentId: Int?,
        repostOf: Int?,
        quoteOf: Int?
    ) async throws -> Post
    func advanced() async throws -> AdvancedInfo
    func logout() async throws
    func webSocketRequest(mode: String, interviewId: String?) throws -> URLRequest
    func clearSession()
}

extension HumanChatAPI {
    /// Convenience for the common single-use invite.
    func vouch() async throws -> VouchResult {
        try await vouch(uses: 1)
    }
}

/// Native client for the Worker. It sends the same headers a same-origin browser would
/// (`Origin` + `Sec-Fetch-Site: same-origin`, `__Host-hc` cookie) so the server's origin gate
/// and session handling work unchanged. The session token is held by `SessionTokenStore`.
final class APIClient: HumanChatAPI {
    let baseURL: URL
    let tokenStore: SessionTokenStore
    private let session: URLSession
    private let decoder = JSONDecoder()
    private let encoder = JSONEncoder()

    init(baseURL: URL, tokenStore: SessionTokenStore, session: URLSession? = nil) {
        self.baseURL = baseURL
        self.tokenStore = tokenStore
        if let session {
            self.session = session
        } else {
            let config = URLSessionConfiguration.ephemeral
            config.httpShouldSetCookies = false
            config.httpCookieStorage = nil
            config.httpCookieAcceptPolicy = .never
            config.requestCachePolicy = .reloadIgnoringLocalCacheData
            config.timeoutIntervalForRequest = 20
            config.timeoutIntervalForResource = 30
            config.waitsForConnectivity = false
            self.session = URLSession(configuration: config)
        }
    }

    var origin: String {
        guard let scheme = baseURL.scheme, let host = baseURL.host else { return baseURL.absoluteString }
        if let port = baseURL.port,
           !((scheme == "https" && port == 443) || (scheme == "http" && port == 80)) {
            return "\(scheme)://\(host):\(port)"
        }
        return "\(scheme)://\(host)"
    }

    var hasSession: Bool {
        !(tokenStore.token ?? "").isEmpty
    }

    func clearSession() {
        tokenStore.token = nil
    }

    // MARK: - Endpoints

    func me() async throws -> Human {
        do {
            let (res, _): (MeResponse, HTTPURLResponse) = try await send(MeResponse.self, method: "GET", path: "/api/me")
            guard let human = res.human else { throw APIError(code: res.error ?? "server", status: 200) }
            return human
        } catch let error as APIError where error.status == 401 {
            tokenStore.token = nil
            throw error
        }
    }

    func joinOptions(code: String) async throws -> RegistrationOptions {
        struct Body: Encodable { let code: String }
        let res: OptionsResponse<RegistrationOptions> = try await post("/api/join/options", body: Body(code: code), authenticated: false)
        guard let options = res.options else { throw APIError(code: res.error ?? "server", status: 200) }
        return options
    }

    func register(response: RegistrationPayload) async throws -> RegisterResult {
        struct Body: Encodable { let response: RegistrationPayload }
        let (res, http): (RegisterResponse, HTTPURLResponse) = try await postWithResponse("/api/register", body: Body(response: response), authenticated: false)
        absorbCookies(from: http)
        return RegisterResult(status: res.status ?? .applicant, interviewId: res.interviewId)
    }

    func loginOptions() async throws -> AuthenticationOptions {
        let res: OptionsResponse<AuthenticationOptions> = try await post("/api/login/options", body: EmptyBody())
        guard let options = res.options else { throw APIError(code: res.error ?? "server", status: 200) }
        return options
    }

    func loginVerify(response: AuthenticationPayload) async throws -> Human {
        struct Body: Encodable { let response: AuthenticationPayload }
        let (res, http): (LoginResponse, HTTPURLResponse) = try await postWithResponse("/api/login/verify", body: Body(response: response))
        absorbCookies(from: http)
        guard let human = res.human else { throw APIError(code: res.error ?? "server", status: 200) }
        return human
    }

    func reauthOptions() async throws -> AuthenticationOptions {
        let res: OptionsResponse<AuthenticationOptions> = try await post("/api/reauth/options", body: EmptyBody())
        guard let options = res.options else { throw APIError(code: res.error ?? "server", status: 200) }
        return options
    }

    func reauthVerify(response: AuthenticationPayload) async throws -> Double {
        struct Body: Encodable { let response: AuthenticationPayload }
        let res: FreshResponse = try await post("/api/reauth/verify", body: Body(response: response))
        guard let freshUntil = res.freshUntil else { throw APIError(code: res.error ?? "server", status: 200) }
        return freshUntil
    }

    func interviewRetry() async throws -> String? {
        let res: InterviewResponse = try await post("/api/interview/retry", body: EmptyBody())
        return res.interviewId
    }

    func disputeStart() async throws -> String? {
        let res: InterviewResponse = try await post("/api/dispute/start", body: EmptyBody())
        return res.interviewId
    }

    func updateName(_ name: String) async throws -> String {
        struct Body: Encodable { let name: String }
        let res: NameResponse = try await post("/api/name", body: Body(name: name))
        guard let saved = res.name else { throw APIError(code: res.error ?? "server", status: 200) }
        return saved
    }

    func vouch(uses: Int) async throws -> VouchResult {
        struct Body: Encodable { let uses: Int }
        let clamped = min(1_000_000, max(1, uses))
        let res: VouchResponse = try await post("/api/vouch", body: Body(uses: clamped))
        guard let code = res.code, let path = res.path else { throw APIError(code: res.error ?? "server", status: 200) }
        return VouchResult(
            code: code,
            path: path,
            expiresAt: res.expiresAt ?? 0,
            uses: res.uses ?? clamped,
            power: res.power
        )
    }

    func feed() async throws -> [Post] {
        let (res, _): (FeedResponse, HTTPURLResponse) = try await send(FeedResponse.self, method: "GET", path: "/api/feed")
        if res.ok == false { throw APIError(code: res.error ?? "server", status: 200) }
        return res.posts ?? []
    }

    func postFeed(
        text: String?,
        parts: [PostPart]?,
        parentId: Int?,
        repostOf: Int?,
        quoteOf: Int?
    ) async throws -> Post {
        struct Body: Encodable {
            let text: String?
            let parts: [PostPart]?
            let parentId: Int?
            let repostOf: Int?
            let quoteOf: Int?
        }
        let body = Body(text: text, parts: parts, parentId: parentId, repostOf: repostOf, quoteOf: quoteOf)
        let res: FeedPostResponse = try await post("/api/feed", body: body)
        if res.ok == false { throw APIError(code: res.error ?? "server", status: 200) }
        guard let post = res.post else { throw APIError(code: res.error ?? "server", status: 200) }
        return post
    }

    func advanced() async throws -> AdvancedInfo {
        let (res, _): (AdvancedResponse, HTTPURLResponse) = try await send(AdvancedResponse.self, method: "GET", path: "/api/advanced")
        if res.ok == false { throw APIError(code: res.error ?? "server", status: 200) }
        return res.info
    }

    func flag(targetId: String) async throws {
        struct Body: Encodable { let targetId: String }
        let res: SimpleResponse = try await post("/api/flag", body: Body(targetId: targetId))
        if res.ok == false { throw APIError(code: res.error ?? "error", status: 200) }
    }

    func presaleReserve() async throws -> Bool {
        let res: HeldResponse = try await post("/api/presale/reserve", body: EmptyBody())
        return res.held ?? false
    }

    func presaleCancel() async throws -> Bool {
        let res: HeldResponse = try await post("/api/presale/cancel", body: EmptyBody())
        return res.held ?? false
    }

    func ticket(audience: String) async throws -> String {
        struct Body: Encodable { let audience: String }
        let res: TicketResponse = try await post("/api/ticket", body: Body(audience: audience))
        guard let ticket = res.ticket, !ticket.isEmpty else {
            throw APIError(code: res.error ?? "server", status: 200)
        }
        return ticket
    }

    func logout() async throws {
        defer { tokenStore.token = nil }
        let (_, http): (SimpleResponse, HTTPURLResponse) = try await postWithResponse("/api/logout", body: EmptyBody())
        absorbCookies(from: http)
    }

    func webSocketRequest(mode: String, interviewId: String? = nil) throws -> URLRequest {
        var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)
        components?.scheme = baseURL.scheme == "http" ? "ws" : "wss"
        components?.path = "/ws"
        var items = [URLQueryItem(name: "mode", value: mode)]
        if let interviewId { items.append(URLQueryItem(name: "id", value: interviewId)) }
        components?.queryItems = items
        guard let url = components?.url else { throw APIError(code: "server", status: 0) }
        var request = URLRequest(url: url)
        request.timeoutInterval = 60
        request.setValue(origin, forHTTPHeaderField: "Origin")
        request.setValue("same-origin", forHTTPHeaderField: "Sec-Fetch-Site")
        if let token = tokenStore.token, !token.isEmpty {
            request.setValue("__Host-hc=\(token)", forHTTPHeaderField: "Cookie")
        }
        return request
    }

    // MARK: - Transport

    private struct EmptyBody: Encodable {}
    private struct ServerErrorBody: Decodable { let ok: Bool?; let error: String? }
    private struct MeResponse: Decodable { let ok: Bool?; let human: Human?; let error: String? }
    private struct OptionsResponse<T: Decodable>: Decodable { let ok: Bool?; let options: T?; let error: String? }
    private struct RegisterResponse: Decodable { let ok: Bool?; let status: HumanStatus?; let interviewId: String?; let error: String? }
    private struct LoginResponse: Decodable { let ok: Bool?; let human: Human?; let error: String? }
    private struct FreshResponse: Decodable { let ok: Bool?; let freshUntil: Double?; let error: String? }
    private struct InterviewResponse: Decodable { let ok: Bool?; let interviewId: String?; let error: String? }
    private struct NameResponse: Decodable { let ok: Bool?; let name: String?; let error: String? }
    private struct VouchResponse: Decodable {
        let ok: Bool?
        let code: String?
        let path: String?
        let expiresAt: Double?
        let uses: Int?
        let power: Int?
        let error: String?
    }
    private struct HeldResponse: Decodable { let ok: Bool?; let held: Bool?; let error: String? }
    private struct TicketResponse: Decodable { let ok: Bool?; let ticket: String?; let audience: String?; let expiresAt: Double?; let error: String? }
    private struct SimpleResponse: Decodable { let ok: Bool?; let error: String? }
    private struct FeedResponse: Decodable { let ok: Bool?; let posts: [Post]?; let error: String? }
    private struct FeedPostResponse: Decodable { let ok: Bool?; let post: Post?; let error: String? }
    private struct AdvancedResponse: Decodable {
        let ok: Bool?
        let error: String?
        let info: AdvancedInfo

        private enum CodingKeys: String, CodingKey {
            case ok, error
        }

        init(from decoder: Decoder) throws {
            self.info = try AdvancedInfo(from: decoder)
            let container = try decoder.container(keyedBy: CodingKeys.self)
            self.ok = try? container.decode(Bool.self, forKey: .ok)
            self.error = try? container.decode(String.self, forKey: .error)
        }
    }

    private func makeRequest(_ method: String, _ path: String, bodyData: Data?, authenticated: Bool) throws -> URLRequest {
        guard let url = URL(string: path, relativeTo: baseURL)?.absoluteURL else {
            throw APIError(code: "server", status: 0)
        }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue(origin, forHTTPHeaderField: "Origin")
        request.setValue("same-origin", forHTTPHeaderField: "Sec-Fetch-Site")
        if let bodyData {
            request.httpBody = bodyData
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        if authenticated, let token = tokenStore.token, !token.isEmpty {
            request.setValue("__Host-hc=\(token)", forHTTPHeaderField: "Cookie")
        }
        return request
    }

    private func post<Response: Decodable, Body: Encodable>(_ path: String, body: Body, authenticated: Bool = true) async throws -> Response {
        let (res, _): (Response, HTTPURLResponse) = try await postWithResponse(path, body: body, authenticated: authenticated)
        return res
    }

    private func postWithResponse<Response: Decodable, Body: Encodable>(_ path: String, body: Body, authenticated: Bool = true) async throws -> (Response, HTTPURLResponse) {
        let bodyData: Data
        do { bodyData = try encoder.encode(body) } catch { throw APIError(code: "server", status: 0) }
        let request = try makeRequest("POST", path, bodyData: bodyData, authenticated: authenticated)
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            throw TransportError()
        }
        return try decodeResponse(Response.self, data: data, response: response)
    }

    private func send<Response: Decodable>(_ type: Response.Type, method: String, path: String) async throws -> (Response, HTTPURLResponse) {
        let request = try makeRequest(method, path, bodyData: nil, authenticated: true)
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            throw TransportError()
        }
        return try decodeResponse(Response.self, data: data, response: response)
    }

    private func decodeResponse<Response: Decodable>(_ type: Response.Type, data: Data, response: URLResponse) throws -> (Response, HTTPURLResponse) {
        guard let http = response as? HTTPURLResponse else { throw TransportError() }
        if !(200..<300).contains(http.statusCode) {
            let body = try? decoder.decode(ServerErrorBody.self, from: data)
            throw APIError(code: body?.error ?? "error", status: http.statusCode)
        }
        do {
            return (try decoder.decode(Response.self, from: data), http)
        } catch {
            throw APIError(code: "server", status: http.statusCode)
        }
    }

    /// Reads `Set-Cookie: __Host-hc=...` and mirrors it into the token store.
    private func absorbCookies(from response: HTTPURLResponse) {
        let prefix = "__Host-hc="
        for (key, value) in response.allHeaderFields {
            let name = (key as? String ?? String(describing: key)).lowercased()
            guard name == "set-cookie", let raw = value as? String else { continue }
            let first = raw.split(separator: ";", maxSplits: 1, omittingEmptySubsequences: false)
                .first.map(String.init)?
                .trimmingCharacters(in: .whitespaces) ?? ""
            guard first.hasPrefix(prefix) else { continue }
            let token = String(first.dropFirst(prefix.count)).trimmingCharacters(in: .whitespaces)
            let lower = raw.lowercased()
            if token.isEmpty || lower.contains("max-age=0") {
                tokenStore.token = nil
            } else {
                tokenStore.token = token
            }
        }
    }
}
