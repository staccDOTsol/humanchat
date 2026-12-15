import SwiftUI

/// Removed / access ended.
struct GoneView: View {
    @ObservedObject var model: AppModel

    var body: some View {
        ScreenContainer {
            Text("Access ended.")
                .font(Theme.h1)
                .foregroundStyle(Theme.text)
                .tracking(-0.5)
                .accessibilityIdentifier("gone-title")
            Text("This passkey can no longer enter.")
                .font(Theme.lead)
                .foregroundStyle(Theme.muted)
            Button {
                model.me = nil
                model.show(.landing)
            } label: {
                Text("Back to start")
                    .font(Theme.body)
                    .foregroundStyle(Theme.accent)
                    .frame(minHeight: 44)
            }
            .buttonStyle(PressStyle())
            .accessibilityIdentifier("gone-home-link")
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("screen-gone")
    }
}
