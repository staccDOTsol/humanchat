import SwiftUI

/// `/v/<code>` invite screen: one passkey, then the interview.
struct JoinView: View {
    @ObservedObject var model: AppModel
    let code: String

    @State private var busy = false
    @State private var message = ""
    @State private var bad = false

    var body: some View {
        ScreenContainer {
            Text("You were invited.")
                .font(Theme.h1)
                .foregroundStyle(Theme.text)
                .tracking(-0.5)
                .accessibilityIdentifier("join-title")
            Text("Create one passkey to start.")
                .font(Theme.lead)
                .foregroundStyle(Theme.muted)
            PrimaryButton(title: busy ? "One moment" : "Create passkey", disabled: busy) {
                Task { await join() }
            }
            .accessibilityIdentifier("join-btn")
            StatusText(message: message, isBad: bad)
                .accessibilityIdentifier("join-msg")
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("screen-join")
    }

    @MainActor
    private func join() async {
        guard !busy else { return }
        busy = true
        bad = false
        message = "Opening your passkey..."
        do {
            let options = try await model.api.joinOptions(code: code)
            let payload = try await model.passkeys.register(
                challenge: options.challenge,
                userName: options.user.name,
                userID: options.user.id,
                excludeCredentials: options.excludeCredentials ?? []
            )
            message = "Creating your account..."
            _ = try await model.api.register(response: payload)
            if let human = await model.loadMe() {
                model.route(for: human)
            } else {
                model.show(.interview)
            }
        } catch {
            busy = false
            bad = true
            message = ErrorCopy.message(for: error)
        }
    }
}
