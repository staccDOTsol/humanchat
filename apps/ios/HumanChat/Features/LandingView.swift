import SwiftUI

/// `/` landing: one line, one button, plus the same proxy note the website shows.
/// No jargon ever appears on this screen.
struct LandingView: View {
    @ObservedObject var model: AppModel
    @State private var message = ""
    @State private var bad = false

    static let proxyNoteText = "This website is a proxy, not ideal, convenience only. If you care, download the app."
    static let proxyNoteURL = URL(string: "https://github.com/staccDOTsol/humanchat/releases/tag/v1.0.0")!

    var body: some View {
        ScreenContainer {
            Text("Humans chat with humans. Every human here was vouched for.")
                .font(Theme.h1)
                .foregroundStyle(Theme.text)
                .tracking(-0.5)
                .lineSpacing(2)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("landing-line")
            Text("This website is a proxy, not ideal, convenience only. If you care, [download the app](https://github.com/staccDOTsol/humanchat/releases/tag/v1.0.0).")
                .font(.footnote)
                .foregroundStyle(Theme.text)
                .tint(Theme.accent)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("ios-proxy-note")
            PrimaryButton(title: "Sign in with a passkey") {
                model.show(.login)
            }
            .accessibilityIdentifier("landing-login-btn")
            StatusText(message: message, isBad: bad)
                .accessibilityIdentifier("landing-msg")
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("screen-landing")
    }
}
