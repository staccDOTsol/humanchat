import SwiftUI

/// `/login`: passkey sign-in using discoverable credentials.
struct LoginView: View {
    @ObservedObject var model: AppModel

    @State private var busy = false
    @State private var message = ""
    @State private var bad = false

    var body: some View {
        ScreenContainer {
            Text("Welcome back.")
                .font(Theme.h1)
                .foregroundStyle(Theme.text)
                .tracking(-0.5)
                .accessibilityIdentifier("login-title")
            Text("Use your passkey to sign in.")
                .font(Theme.lead)
                .foregroundStyle(Theme.muted)
            PrimaryButton(title: busy ? "One moment" : "Continue with passkey", disabled: busy) {
                Task { await login() }
            }
            .accessibilityIdentifier("login-btn")
            StatusText(message: message, isBad: bad)
                .accessibilityIdentifier("login-msg")
            // The web page relies on the browser's Back button; native needs its own way back.
            Button {
                model.show(.landing)
            } label: {
                Text("Back")
                    .font(Theme.body)
                    .foregroundStyle(Theme.accent)
                    .frame(minHeight: 44)
            }
            .buttonStyle(PressStyle())
            .accessibilityIdentifier("login-back")
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("screen-login")
    }

    @MainActor
    private func login() async {
        guard !busy else { return }
        busy = true
        bad = false
        message = "Opening your passkey..."
        do {
            let options = try await model.api.loginOptions()
            let assertion = try await model.passkeys.assert(
                challenge: options.challenge,
                allowedCredentials: options.allowCredentials ?? []
            )
            message = "Signing in..."
            let human = try await model.api.loginVerify(response: assertion)
            model.route(for: human)
        } catch {
            busy = false
            bad = true
            if let apiError = error as? APIError, apiError.code == "challenge_used" {
                message = "That sign-in expired. Try again."
            } else {
                message = ErrorCopy.message(for: error)
            }
        }
    }
}
