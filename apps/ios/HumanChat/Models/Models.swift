import Foundation

enum HumanStatus: String, Codable, Equatable {
    case applicant
    case probation
    case proven
    case disputed
    case removed
}

/// Profile shape from `GET /api/me` (see `docs/API.md`, Human profile).
struct Human: Codable, Equatable, Identifiable {
    let id: String
    var name: String
    var nameEdited: Bool
    var status: HumanStatus
    var standing: Int
    var freshUntil: Double
    var fresh: Bool
    var presaleHeld: Bool
    var frozen: Bool
    var activeInterviewId: String?
    var disputeDeadlineAt: Double?
    var power: Int? = nil
    var vouchStake: Int? = nil
    var rank: Int? = nil
    var players: Int? = nil

    /// Server-provided power when present, otherwise the floor of `standing / 25`
    /// (or the server's stake when one was supplied). Never negative.
    var resolvedPower: Int {
        if let power { return max(0, power) }
        let stake = vouchStake ?? 25
        let divisor = stake > 0 ? stake : 25
        return max(0, standing / divisor)
    }
}

struct RegisterResult: Equatable {
    let status: HumanStatus
    let interviewId: String?
}

struct VouchResult: Equatable {
    let code: String
    let path: String
    let expiresAt: Double
    let uses: Int
    let power: Int?

    init(code: String, path: String, expiresAt: Double, uses: Int = 1, power: Int? = nil) {
        self.code = code
        self.path = path
        self.expiresAt = expiresAt
        self.uses = uses
        self.power = power
    }
}

struct ChatMessage: Codable, Equatable, Identifiable {
    let id: Int
    let room: String
    let author: String
    let name: String
    let text: String
    let at: Double
}

// MARK: - Feed shapes

struct PostPart: Codable, Equatable {
    let mime: String
    let content: String

    init(mime: String, content: String) {
        self.mime = mime
        self.content = content
    }

    private enum CodingKeys: String, CodingKey {
        case mime
        case content
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.mime = (try? container.decode(String.self, forKey: .mime)) ?? ""
        self.content = (try? container.decode(String.self, forKey: .content)) ?? ""
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(mime, forKey: .mime)
        try container.encode(content, forKey: .content)
    }
}

struct Embed: Decodable, Equatable {
    let id: Int
    let author: String
    let name: String
    let text: String
    let at: Double?
    let parts: [PostPart]

    init(
        id: Int = 0,
        author: String = "",
        name: String = "",
        text: String = "",
        at: Double? = nil,
        parts: [PostPart] = []
    ) {
        self.id = id
        self.author = author
        self.name = name
        self.text = text
        self.at = at
        self.parts = parts
    }

    private enum CodingKeys: String, CodingKey {
        case id, author, name, text, at, parts
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? container.decode(Int.self, forKey: .id)) ?? 0
        self.author = (try? container.decode(String.self, forKey: .author)) ?? ""
        self.name = (try? container.decode(String.self, forKey: .name)) ?? ""
        self.text = (try? container.decode(String.self, forKey: .text)) ?? ""
        self.at = Post.decodeFlexibleDouble(container, key: .at)
        self.parts = (try? container.decode([PostPart].self, forKey: .parts)) ?? []
    }

    var displayName: String {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
        let authorTrimmed = author.trimmingCharacters(in: .whitespacesAndNewlines)
        return authorTrimmed.isEmpty ? "Unknown" : authorTrimmed
    }

    var allParts: [PostPart] {
        if !parts.isEmpty { return parts }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return [PostPart(mime: "text/plain", content: text)] }
        return []
    }
}

struct Post: Decodable, Equatable, Identifiable {
    let id: Int
    let author: String?
    let name: String?
    let text: String?
    let at: Double?
    let parentId: Int?
    let parts: [PostPart]?
    let replies: [Post]?
    let repostOf: Int?
    let quoteOf: Int?
    let repost: Embed?
    let quote: Embed?
    let repostCount: Int?

    init(
        id: Int,
        author: String? = nil,
        name: String? = nil,
        text: String? = nil,
        at: Double? = nil,
        parentId: Int? = nil,
        parts: [PostPart]? = nil,
        replies: [Post]? = nil,
        repostOf: Int? = nil,
        quoteOf: Int? = nil,
        repost: Embed? = nil,
        quote: Embed? = nil,
        repostCount: Int? = nil
    ) {
        self.id = id
        self.author = author
        self.name = name
        self.text = text
        self.at = at
        self.parentId = parentId
        self.parts = parts
        self.replies = replies
        self.repostOf = repostOf
        self.quoteOf = quoteOf
        self.repost = repost
        self.quote = quote
        self.repostCount = repostCount
    }

    private enum CodingKeys: String, CodingKey {
        case id, author, name, text, at, parentId, parts, replies
        case repostOf, quoteOf, repost, quote, repostCount
    }

    static func decodeFlexibleDouble<K: CodingKey>(_ container: KeyedDecodingContainer<K>, key: K) -> Double? {
        if let value = try? container.decode(Double.self, forKey: key) { return value }
        if let value = try? container.decode(Int.self, forKey: key) { return Double(value) }
        if let value = try? container.decode(String.self, forKey: key) { return Double(value) }
        return nil
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try container.decode(Int.self, forKey: .id)
        self.author = try? container.decode(String.self, forKey: .author)
        self.name = try? container.decode(String.self, forKey: .name)
        self.text = try? container.decode(String.self, forKey: .text)
        self.at = Post.decodeFlexibleDouble(container, key: .at)
        self.parentId = try? container.decode(Int.self, forKey: .parentId)
        self.parts = try? container.decode([PostPart].self, forKey: .parts)
        self.replies = try? container.decode([Post].self, forKey: .replies)
        self.repostOf = try? container.decode(Int.self, forKey: .repostOf)
        self.quoteOf = try? container.decode(Int.self, forKey: .quoteOf)
        self.repost = try? container.decode(Embed.self, forKey: .repost)
        self.quote = try? container.decode(Embed.self, forKey: .quote)
        self.repostCount = try? container.decode(Int.self, forKey: .repostCount)
    }

    var displayName: String {
        let trimmed = (name ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
        let authorTrimmed = (author ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return authorTrimmed.isEmpty ? "Unknown" : authorTrimmed
    }

    var allParts: [PostPart] {
        if let parts, !parts.isEmpty { return parts }
        let trimmed = (text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return [PostPart(mime: "text/plain", content: text ?? "")] }
        return []
    }

    var allReplies: [Post] { replies ?? [] }
}

// MARK: - Advanced panel shapes

enum JSONValue: Decodable, Equatable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case null
    case array([JSONValue])
    case object([String: JSONValue])

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode(Double.self) {
            self = .number(value)
        } else if let value = try? container.decode(String.self) {
            self = .string(value)
        } else if let value = try? container.decode([JSONValue].self) {
            self = .array(value)
        } else if let value = try? container.decode([String: JSONValue].self) {
            self = .object(value)
        } else {
            self = .null
        }
    }
}

struct ForkInfo: Decodable, Equatable {
    let commitment: String
    let status: String

    init(commitment: String, status: String) {
        self.commitment = commitment
        self.status = status
    }

    private enum CodingKeys: String, CodingKey {
        case commitment, status
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.commitment = (try? container.decode(String.self, forKey: .commitment)) ?? ""
        self.status = (try? container.decode(String.self, forKey: .status)) ?? ""
    }
}

struct VouchesSummary: Decodable, Equatable {
    let created: Int
    let used: Int
    let unused: Int
    let expired: Int

    init(created: Int = 0, used: Int = 0, unused: Int = 0, expired: Int = 0) {
        self.created = created
        self.used = used
        self.unused = unused
        self.expired = expired
    }

    private enum CodingKeys: String, CodingKey {
        case created, used, unused, expired
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.created = (try? container.decode(Int.self, forKey: .created)) ?? 0
        self.used = (try? container.decode(Int.self, forKey: .used)) ?? 0
        self.unused = (try? container.decode(Int.self, forKey: .unused)) ?? 0
        self.expired = (try? container.decode(Int.self, forKey: .expired)) ?? 0
    }
}

struct SlashesSummary: Decodable, Equatable {
    let count: Int
    let rows: [JSONValue]

    init(count: Int = 0, rows: [JSONValue] = []) {
        self.count = count
        self.rows = rows
    }

    private enum CodingKeys: String, CodingKey {
        case count, rows
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.count = (try? container.decode(Int.self, forKey: .count)) ?? 0
        self.rows = (try? container.decode([JSONValue].self, forKey: .rows)) ?? []
    }
}

struct AdvancedInfo: Decodable, Equatable {
    let fork: ForkInfo?
    let balance: String
    let vouches: VouchesSummary
    let slashes: SlashesSummary
    let humanStatus: HumanStatus?

    init(
        fork: ForkInfo? = nil,
        balance: String = "0",
        vouches: VouchesSummary = VouchesSummary(),
        slashes: SlashesSummary = SlashesSummary(),
        humanStatus: HumanStatus? = nil
    ) {
        self.fork = fork
        self.balance = balance
        self.vouches = vouches
        self.slashes = slashes
        self.humanStatus = humanStatus
    }

    private enum CodingKeys: String, CodingKey {
        case fork, balance, vouches, slashes, humanStatus
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.fork = try? container.decode(ForkInfo.self, forKey: .fork)
        if let value = try? container.decode(String.self, forKey: .balance) {
            self.balance = value
        } else if let value = try? container.decode(Int.self, forKey: .balance) {
            self.balance = String(value)
        } else if let value = try? container.decode(Double.self, forKey: .balance) {
            self.balance = String(value)
        } else {
            self.balance = "0"
        }
        self.vouches = (try? container.decode(VouchesSummary.self, forKey: .vouches)) ?? VouchesSummary()
        self.slashes = (try? container.decode(SlashesSummary.self, forKey: .slashes)) ?? SlashesSummary()
        self.humanStatus = try? container.decode(HumanStatus.self, forKey: .humanStatus)
    }
}

enum AdvancedCopy {
    static func forkText(fork: ForkInfo?, humanStatus: HumanStatus?) -> String {
        if let fork {
            let status = fork.status.trimmingCharacters(in: .whitespacesAndNewlines)
            let commitment = fork.commitment.trimmingCharacters(in: .whitespacesAndNewlines)
            let joined = [status, commitment].filter { !$0.isEmpty }.joined(separator: " ")
            return joined.isEmpty ? "Minted" : joined
        }
        return "Minting"
    }

    static func vouchesText(_ vouches: VouchesSummary) -> String {
        "\(vouches.created) created · \(vouches.used) used · \(vouches.unused) unused · \(vouches.expired) expired"
    }
}

// MARK: - WebAuthn option and response shapes

struct CredentialDescriptorJSON: Codable, Equatable {
    let id: String
    let type: String?
    let transports: [String]?
}

struct RegistrationOptions: Codable, Equatable {
    struct RP: Codable, Equatable {
        let id: String?
        let name: String?
    }

    struct User: Codable, Equatable {
        let id: String
        let name: String
        let displayName: String?
    }

    let challenge: String
    let rp: RP?
    let user: User
    let timeout: Double?
    let excludeCredentials: [CredentialDescriptorJSON]?
}

struct AuthenticationOptions: Codable, Equatable {
    let challenge: String
    let rpId: String?
    let timeout: Double?
    let allowCredentials: [CredentialDescriptorJSON]?
    let userVerification: String?
}

/// `RegistrationResponseJSON` as verified by `@simplewebauthn/server` (`src/webauthn.ts`).
struct RegistrationPayload: Codable, Equatable {
    struct Response: Codable, Equatable {
        let clientDataJSON: String
        let attestationObject: String
        let transports: [String]?
    }

    let id: String
    let rawId: String
    let type: String
    let clientExtensionResults: [String: String]
    let authenticatorAttachment: String?
    let response: Response
}

/// `AuthenticationResponseJSON` as verified by `@simplewebauthn/server` (`src/webauthn.ts`).
struct AuthenticationPayload: Codable, Equatable {
    struct Response: Codable, Equatable {
        let clientDataJSON: String
        let authenticatorData: String
        let signature: String
        let userHandle: String?
    }

    let id: String
    let rawId: String
    let type: String
    let clientExtensionResults: [String: String]
    let authenticatorAttachment: String?
    let response: Response
}

// MARK: - WebSocket frames

struct WSYou: Decodable, Equatable {
    let id: String
    let name: String
    let status: HumanStatus?
    let standing: Int
    let freshUntil: Double?
    let fresh: Bool
    let power: Int?
    let vouchStake: Int?
    let rank: Int?
    let players: Int?
}

/// Every server frame on `/ws` (chat and interview), decoded leniently so unknown fields are ignored.
struct WSFrame: Decodable, Equatable {
    let type: String
    let index: Int?
    let total: Int?
    let question: String?
    let startedAt: Double?
    let deadlineAt: Double?
    let state: String?
    let admitted: Bool?
    let status: String?
    let cleared: Bool?
    let reason: String?
    let busy: Bool?
    let code: String?
    let room: String?
    let you: WSYou?
    let messages: [ChatMessage]?
    let message: ChatMessage?
}

// MARK: - Outgoing WebSocket frames

struct EditFrame: Encodable, Equatable {
    var type: String = "edit"
    let at: Int
    let del: Int
    let ins: String
}

struct FinalFrame: Encodable, Equatable {
    var type: String = "final"
    let text: String
}

struct SendFrame: Encodable, Equatable {
    var type: String = "send"
    let text: String
}

enum Wire {
    static func encode<T: Encodable>(_ value: T) -> String? {
        guard let data = try? JSONEncoder().encode(value) else { return nil }
        return String(data: data, encoding: .utf8)
    }

    static func decode<T: Decodable>(_ type: T.Type, from text: String) -> T? {
        guard let data = text.data(using: .utf8) else { return nil }
        return try? JSONDecoder().decode(type, from: data)
    }
}
