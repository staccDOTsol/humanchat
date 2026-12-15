import Foundation

/// An error returned by the humanchat Worker (`{"ok":false,"error":"<code>"}`).
struct APIError: Error, Equatable {
    let code: String
    let status: Int
}

/// The request never reached the Worker or no response came back.
struct TransportError: Error, Equatable {}

/// Copies of the on-screen strings from `public/app.js` (`msgFor`), kept word for word.
enum ErrorCopy {
    static func message(forCode code: String?) -> String {
        switch code {
        case "invalid_code", "code_used", "founder_used", "challenge_used":
            return "This link is used or expired."
        case "rate_code", "rate_ip":
            return "Too many tries. Wait a little."
        case "fresh_required":
            return "Verify your passkey to keep sending."
        case "paste":
            return "Paste is off. Type it."
        case "typing":
            return "Type it yourself, a little slower."
        case "rate":
            return "Slow down a little."
        case "length":
            return "Keep it under 500."
        case "room_full":
            return "That room is full."
        case "once":
            return "Name can change once."
        case "invalid_name":
            return "Use two words and three digits."
        case "frozen":
            return "Invites are paused."
        case "standing":
            return "You need 25 standing to invite."
        case "live_code":
            return "You already have a live invite."
        case "full":
            return "No spots left."
        case "auth":
            return "Sign in again."
        case "proven_only":
            return "This unlocks when proven."
        case "not_allowed", "self", "limit", "open_dispute":
            return "Cannot flag right now."
        default:
            return "Something went wrong. Try again."
        }
    }

    static func message(for error: Error) -> String {
        if let api = error as? APIError {
            return message(forCode: api.code)
        }
        if let passkey = error as? PasskeyError {
            switch passkey {
            case .cancelled:
                return "Passkey was cancelled."
            case .failed, .invalidResponse:
                return "Could not open your passkey. Try again."
            }
        }
        if error is TransportError || error is URLError {
            return "Could not connect. Try again."
        }
        return "Something went wrong. Try again."
    }
}
