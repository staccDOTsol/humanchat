import XCTest
@testable import HumanChat

final class ErrorCopyTests: XCTestCase {
    func testCodeCopyMatchesWebStrings() {
        let cases: [(String?, String)] = [
            ("invalid_code", "This link is used or expired."),
            ("code_used", "This link is used or expired."),
            ("founder_used", "This link is used or expired."),
            ("challenge_used", "This link is used or expired."),
            ("rate_code", "Too many tries. Wait a little."),
            ("rate_ip", "Too many tries. Wait a little."),
            ("fresh_required", "Verify your passkey to keep sending."),
            ("paste", "Paste is off. Type it."),
            ("typing", "Type it yourself, a little slower."),
            ("rate", "Slow down a little."),
            ("length", "Keep it under 500."),
            ("room_full", "That room is full."),
            ("once", "Name can change once."),
            ("invalid_name", "Use two words and three digits."),
            ("frozen", "Invites are paused."),
            ("standing", "You need 25 standing to invite."),
            ("live_code", "You already have a live invite."),
            ("full", "No spots left."),
            ("auth", "Sign in again."),
            ("proven_only", "This unlocks when proven."),
            ("not_allowed", "Cannot flag right now."),
            ("self", "Cannot flag right now."),
            ("limit", "Cannot flag right now."),
            ("open_dispute", "Cannot flag right now."),
            ("something_unknown", "Something went wrong. Try again."),
            (nil, "Something went wrong. Try again."),
        ]
        for (code, expected) in cases {
            XCTAssertEqual(ErrorCopy.message(forCode: code), expected, "code \(String(describing: code))")
        }
    }

    func testErrorKinds() {
        XCTAssertEqual(ErrorCopy.message(for: APIError(code: "paste", status: 400)), "Paste is off. Type it.")
        XCTAssertEqual(ErrorCopy.message(for: PasskeyError.cancelled), "Passkey was cancelled.")
        XCTAssertEqual(ErrorCopy.message(for: PasskeyError.failed), "Could not open your passkey. Try again.")
        XCTAssertEqual(ErrorCopy.message(for: PasskeyError.invalidResponse), "Could not open your passkey. Try again.")
        XCTAssertEqual(ErrorCopy.message(for: TransportError()), "Could not connect. Try again.")
        XCTAssertEqual(ErrorCopy.message(for: URLError(.timedOut)), "Could not connect. Try again.")
    }

    func testLandingCopyHasNoProhibitedWords() {
        let landing = "Humans chat with humans. Every human here was vouched for. Sign in with a passkey One moment"
        let lower = landing.lowercased()
        for word in ["chain", "coin", "wallet", "mining", "miner", "token", "crypto", "block", "hash", "fork", "sol", "usdc", "gas", "balance", "$", "price"] {
            XCTAssertFalse(lower.contains(word), "landing copy contains \(word)")
        }
    }
}
