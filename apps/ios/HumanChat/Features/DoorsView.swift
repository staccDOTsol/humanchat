import SwiftUI
import UIKit

/// `/doors`: proven-only passes and presale spot. Non-proven humans see only the denied card.
struct DoorsView: View {
    @ObservedObject var model: AppModel
    @StateObject private var vm: DoorsViewModel

    init(model: AppModel) {
        self.model = model
        _vm = StateObject(wrappedValue: DoorsViewModel(model: model))
    }

    var body: some View {
        ScreenContainer(spacing: 16) {
            if !vm.loaded {
                Text("One moment")
                    .font(Theme.body)
                    .foregroundStyle(Theme.muted)
            } else if vm.isProven {
                doorsCard
            } else {
                deniedCard
            }
        }
        .task { await vm.start() }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("screen-doors")
    }

    private var doorsCard: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("HUMANS-ONLY")
                .font(.system(size: 12, weight: .bold))
                .tracking(1.6)
                .foregroundStyle(Theme.accent)
            Text("Doors")
                .font(Theme.h1)
                .foregroundStyle(Theme.text)
            Text("Passes for proven humans.")
                .font(Theme.lead)
                .foregroundStyle(Theme.muted)
                .fixedSize(horizontal: false, vertical: true)

            VStack(alignment: .leading, spacing: 10) {
                Text("PASSES")
                    .font(.system(size: 12, weight: .bold))
                    .tracking(1.6)
                    .foregroundStyle(Theme.accent)
                LazyVGrid(
                    columns: [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)],
                    spacing: 8
                ) {
                    passButton(title: "Zoo pass", audience: "zoo", identifier: "ticket-zoo")
                    passButton(title: "Lping pass", audience: "lping", identifier: "ticket-lping")
                    passButton(title: "Surebets pass", audience: "surebets", identifier: "ticket-surebets")
                    passButton(title: "Presale pass", audience: "hashfun-presale", identifier: "ticket-hashfun-presale")
                }
                if let ticket = vm.ticket {
                    TicketText(text: ticket)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(12)
                        .background(Theme.bg.opacity(0.6))
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line, lineWidth: 1))
                        .accessibilityIdentifier("ticket-output")
                }
            }

            VStack(alignment: .leading, spacing: 10) {
                Text("PRESALE")
                    .font(.system(size: 12, weight: .bold))
                    .tracking(1.6)
                    .foregroundStyle(Theme.accent)
                Text(vm.presaleStatusText)
                    .font(Theme.pill)
                    .foregroundStyle(Theme.text)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 4)
                    .frame(minHeight: 28)
                    .background(Theme.panel)
                    .overlay(Capsule().stroke(Theme.line, lineWidth: 1))
                    .clipShape(Capsule())
                    .accessibilityIdentifier("presale-status")
                FlowLayout(spacing: 8) {
                    SecondaryButton(title: "Hold my spot", disabled: vm.presaleBusy) {
                        vm.reservePresale()
                    }
                    .accessibilityIdentifier("presale-reserve")
                    SecondaryButton(title: "Release spot", disabled: vm.presaleBusy) {
                        vm.cancelPresale()
                    }
                    .accessibilityIdentifier("presale-cancel")
                }
            }

            StatusText(message: vm.status, isBad: vm.statusBad)
                .accessibilityIdentifier("doors-error")

            SecondaryButton(title: "Back to lounge") {
                vm.backToChat()
            }
            .accessibilityIdentifier("doors-back")
        }
        .padding(24)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.panel)
        .clipShape(RoundedRectangle(cornerRadius: 24))
        .overlay(RoundedRectangle(cornerRadius: 24).stroke(Theme.line, lineWidth: 1))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("doors")
    }

    private var deniedCard: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("DOORS")
                .font(.system(size: 12, weight: .bold))
                .tracking(1.6)
                .foregroundStyle(Theme.accent)
            Text("For proven humans.")
                .font(Theme.h1)
                .foregroundStyle(Theme.text)
                .fixedSize(horizontal: false, vertical: true)
            Text("These doors open once you are proven.")
                .font(Theme.lead)
                .foregroundStyle(Theme.muted)
                .fixedSize(horizontal: false, vertical: true)
            SecondaryButton(title: "Back to lounge") {
                vm.backToChat()
            }
            .accessibilityIdentifier("doors-denied-back")
        }
        .padding(24)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.panel)
        .clipShape(RoundedRectangle(cornerRadius: 24))
        .overlay(RoundedRectangle(cornerRadius: 24).stroke(Theme.line, lineWidth: 1))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("doors-denied")
    }

    private func passButton(title: String, audience: String, identifier: String) -> some View {
        Button {
            vm.requestTicket(audience: audience)
        } label: {
            Text(title)
                .font(Theme.secondaryButton)
                .foregroundStyle(Theme.text)
                .lineLimit(1)
                .minimumScaleFactor(0.75)
                .padding(.horizontal, 8)
                .frame(maxWidth: .infinity, minHeight: 44)
                .background(Theme.panel)
                .clipShape(RoundedRectangle(cornerRadius: Theme.radius))
                .overlay(RoundedRectangle(cornerRadius: Theme.radius).stroke(Theme.line, lineWidth: 1))
                .opacity(vm.passBusy ? 0.55 : 1)
        }
        .buttonStyle(PressStyle())
        .disabled(vm.passBusy)
        .accessibilityIdentifier(identifier)
    }
}

/// Monospaced, character-wrapping output for the returned pass string.
private struct TicketText: UIViewRepresentable {
    let text: String

    func makeUIView(context: Context) -> UILabel {
        let label = UILabel()
        label.numberOfLines = 0
        label.lineBreakMode = .byCharWrapping
        label.font = UIFont.monospacedSystemFont(ofSize: 12, weight: .regular)
        label.textColor = Theme.uiText
        label.backgroundColor = .clear
        label.isAccessibilityElement = true
        label.accessibilityIdentifier = "ticket-output"
        label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        label.setContentHuggingPriority(.defaultLow, for: .horizontal)
        return label
    }

    func updateUIView(_ uiView: UILabel, context: Context) {
        uiView.text = text
        uiView.accessibilityIdentifier = "ticket-output"
    }
}
