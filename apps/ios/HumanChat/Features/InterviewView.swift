import SwiftUI

/// `/interview`: big question, live ring timer, streamed answer, three prover dots.
struct InterviewView: View {
    @ObservedObject var model: AppModel
    @StateObject private var vm: InterviewViewModel

    init(model: AppModel) {
        self.model = model
        _vm = StateObject(wrappedValue: InterviewViewModel(model: model))
    }

    var body: some View {
        ScreenContainer {
            HStack(alignment: .center) {
                PillLabel(text: "\(vm.step) / 3")
                    .accessibilityIdentifier("interview-step")
                Spacer(minLength: 12)
                CountdownRing(progress: vm.ringProgress, seconds: vm.timerSeconds)
            }
            Text(vm.question)
                .font(Theme.question)
                .foregroundStyle(Theme.text)
                .tracking(-0.4)
                .lineSpacing(2)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("interview-question")
            StreamField(
                text: Binding(get: { vm.answer }, set: { vm.userEdited($0) }),
                placeholder: "",
                minHeight: 92,
                maxHeight: 168,
                isEnabled: vm.inputEnabled,
                autocapitalize: .sentences,
                maxLength: 280,
                focusToken: vm.focusToken,
                identifier: "interview-answer",
                onPasteBlocked: { vm.pasteBlocked() }
            )
            if vm.sendVisible {
                HStack {
                    PrimaryButton(title: vm.sendTitle, disabled: !vm.sendEnabled) {
                        vm.submit()
                    }
                    .accessibilityIdentifier("interview-send-btn")
                }
            }
            HStack(spacing: 12) {
                ForEach(0..<3, id: \.self) { index in
                    ProverDot(state: vm.dots[index])
                        .accessibilityIdentifier("prover-dot-\(index)")
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .frame(minHeight: 24)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("interview-provers")
            StatusText(message: vm.status, isBad: vm.statusBad)
                .accessibilityIdentifier("interview-status")
            if vm.retryVisible {
                HStack {
                    PrimaryButton(title: "Try again") {
                        vm.retry()
                    }
                    .accessibilityIdentifier("interview-retry-btn")
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("screen-interview")
        .task { await vm.start() }
        .onDisappear { vm.leave() }
    }
}

struct ProverDot: View {
    let state: InterviewViewModel.DotState

    private var fill: Color {
        switch state {
        case .green: return Theme.accent
        case .red: return Theme.danger
        case .pending, .idle: return Theme.line
        }
    }

    var body: some View {
        Circle()
            .fill(fill)
            .frame(width: 18, height: 18)
            .overlay(Circle().stroke(fill, lineWidth: 2))
            .accessibilityLabel(label)
    }

    private var label: String {
        switch state {
        case .green: return "Passed"
        case .red: return "Not passed"
        case .pending: return "Checking"
        case .idle: return "Waiting"
        }
    }
}
