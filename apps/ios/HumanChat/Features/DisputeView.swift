import SwiftUI

/// `/dispute`: a flagged human confirms their passkey and starts a re-check interview.
struct DisputeView: View {
    @ObservedObject var model: AppModel

    @State private var busy = false
    @State private var message = ""
    @State private var bad = false
    @State private var prepared = false

    var body: some View {
        ScreenContainer {
            Text("Quick check needed.")
                .font(Theme.h1)
                .foregroundStyle(Theme.text)
                .tracking(-0.5)
                .accessibilityIdentifier("dispute-title")
            Text("Confirm your passkey, then answer three short questions.")
                .font(Theme.lead)
                .foregroundStyle(Theme.muted)
                .fixedSize(horizontal: false, vertical: true)
            PrimaryButton(title: busy ? "One moment" : "Start check", disabled: busy) {
                Task { await startCheck() }
            }
            .accessibilityIdentifier("dispute-start-btn")
            StatusText(message: message, isBad: bad)
                .accessibilityIdentifier("dispute-msg")
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("screen-dispute")
        .task { await prepare() }
    }

    @MainActor
    private func prepare() async {
        guard !prepared else { return }
        prepared = true
        busy = false
        message = ""
        bad = false
        guard let human = await model.loadMe() else {
            model.show(.login)
            return
        }
        if human.status == .removed {
            model.show(.gone)
        } else if human.status != .disputed {
            model.routeByStatus(human.status)
        }
    }

    @MainActor
    private func startCheck() async {
        guard !busy else { return }
        busy = true
        bad = false
        message = "Confirm your passkey..."
        do {
            let options = try await model.api.reauthOptions()
            let assertion = try await model.passkeys.assert(
                challenge: options.challenge,
                allowedCredentials: options.allowCredentials ?? []
            )
            _ = try await model.api.reauthVerify(response: assertion)
            message = "Opening the questions..."
            _ = try await model.api.disputeStart()
            model.show(.interview)
        } catch {
            busy = false
            bad = true
            message = ErrorCopy.message(for: error)
        }
    }
}
