import SwiftUI

struct RootView: View {
    @ObservedObject var model: AppModel

    var body: some View {
        ZStack {
            Theme.bg.ignoresSafeArea()
            switch model.screen {
            case .loading:
                LoadingView()
            case .landing:
                LandingView(model: model)
            case .join(let code):
                JoinView(model: model, code: code)
                    .id(code)
            case .login:
                LoginView(model: model)
            case .interview:
                InterviewView(model: model)
            case .dispute:
                DisputeView(model: model)
            case .chat:
                ChatView(model: model)
            case .feed:
                FeedView(model: model)
            case .doors:
                DoorsView(model: model)
            case .gone:
                GoneView(model: model)
            }
        }
        .tint(Theme.accent)
        .task { await model.boot() }
        .onOpenURL { model.handle(url: $0) }
    }
}
