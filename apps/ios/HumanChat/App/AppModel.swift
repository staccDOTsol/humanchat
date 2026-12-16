import Foundation
import SwiftUI

enum Screen: Equatable {
    case loading
    case landing
    case join(code: String)
    case login
    case interview
    case dispute
    case chat
    case feed
    case doors
    case gone
}

/// App-wide session state and routing. The routes mirror the web app's pages:
/// `/` landing, `/v/<code>` join, `/login`, `/interview`, `/dispute`, `/chat`, gone.
@MainActor
final class AppModel: ObservableObject {
    @Published var screen: Screen = .loading
    @Published var me: Human?

    let api: any HumanChatAPI
    let passkeys: any PasskeyProviding

    private var booted = false

    init(api: any HumanChatAPI, passkeys: any PasskeyProviding) {
        self.api = api
        self.passkeys = passkeys
    }

    /// Builds the production graph. `HUMANCHAT_BASE_URL` / `HUMANCHAT_RP_ID` exist so the app
    /// can be pointed at a local Worker during development; the defaults are the live origin.
    static func live() -> AppModel {
        let env = ProcessInfo.processInfo.environment
        let baseString = env["HUMANCHAT_BASE_URL"].flatMap { $0.isEmpty ? nil : $0 } ?? "https://humanchat.fyi"
        let baseURL = URL(string: baseString) ?? URL(string: "https://humanchat.fyi")!
        let rpID = env["HUMANCHAT_RP_ID"].flatMap { $0.isEmpty ? nil : $0 } ?? "humanchat.fyi"
        let tokenStore: SessionTokenStore
        #if DEBUG
        // Debug builds pointed at a loopback mock (UI tests / local development) may supply a session token.
        if let devToken = env["HUMANCHAT_DEV_TOKEN"], !devToken.isEmpty,
           let host = baseURL.host, host == "127.0.0.1" || host == "localhost" {
            tokenStore = InMemoryTokenStore(token: devToken)
        } else {
            tokenStore = KeychainSessionTokenStore()
        }
        #else
        tokenStore = KeychainSessionTokenStore()
        #endif
        let api = APIClient(baseURL: baseURL, tokenStore: tokenStore)
        let passkeys = PasskeyClient(relyingPartyID: rpID)
        return AppModel(api: api, passkeys: passkeys)
    }

    func boot() async {
        guard !booted else { return }
        booted = true
        // No stored session: land straight on the public screen without waiting on the network.
        if !api.hasSession {
            screen = .landing
            return
        }
        if let human = await loadMe(), human.status != .removed {
            route(for: human)
        } else {
            me = nil
            screen = .landing
        }
    }

    @discardableResult
    func loadMe() async -> Human? {
        do {
            let human = try await api.me()
            me = human
            return human
        } catch {
            me = nil
            return nil
        }
    }

    func route(for human: Human) {
        me = human
        routeByStatus(human.status)
    }

    func routeByStatus(_ status: HumanStatus) {
        switch status {
        case .removed:
            screen = .gone
        case .applicant:
            screen = .interview
        case .disputed:
            screen = .dispute
        case .probation, .proven:
            screen = .chat
        }
    }

    func show(_ next: Screen) {
        screen = next
    }

    /// Handles `humanchat://v/<code>` invite links.
    func handle(url: URL) {
        guard url.scheme?.lowercased() == "humanchat" else { return }
        let parts = url.pathComponents.filter { $0 != "/" && !$0.isEmpty }
        var code: String?
        if url.host?.lowercased() == "v", let first = parts.first {
            code = first
        } else if parts.count >= 2, parts[0].lowercased() == "v" {
            code = parts[1]
        }
        if let code, !code.isEmpty {
            screen = .join(code: code.removingPercentEncoding ?? code)
        }
    }
}
