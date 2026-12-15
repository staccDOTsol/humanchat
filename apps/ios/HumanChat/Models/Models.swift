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
}

struct RegisterResult: Equatable {
    let status: HumanStatus
    let interviewId: String?
}

struct VouchResult: Equatable {
    let code: String
    let path: String
    let expiresAt: Double
}

struct ChatMessage: Codable, Equatable, Identifiable {
    let id: Int
    let room: String
    let author: String
    let name: String
    let text: String
    let at: Double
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
