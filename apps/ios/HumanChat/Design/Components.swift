import SwiftUI

/// Centered, scrollable, mobile-first column: the native equivalent of `#app` + `.screen`.
struct ScreenContainer<Content: View>: View {
    var spacing: CGFloat = 16
    @ViewBuilder var content: () -> Content

    var body: some View {
        GeometryReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: spacing) {
                    content()
                }
                .frame(maxWidth: 720, alignment: .leading)
                .frame(maxWidth: .infinity, alignment: .center)
                .padding(.horizontal, 16)
                .padding(.vertical, 16)
                .frame(minHeight: proxy.size.height, alignment: .center)
            }
            .scrollBounceBehavior(.basedOnSize)
            .scrollDismissesKeyboard(.interactively)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

struct PressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.opacity(configuration.isPressed ? 0.8 : 1)
    }
}

/// The one green primary button per screen (`button.primary`).
struct PrimaryButton: View {
    let title: String
    var disabled: Bool = false
    var fullWidth: Bool = true
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Text(title)
                .font(Theme.primaryButton)
                .foregroundStyle(Theme.accentInk)
                .lineLimit(1)
                .minimumScaleFactor(0.75)
                .padding(.horizontal, 16)
                .padding(.vertical, 10)
                .frame(maxWidth: fullWidth ? .infinity : nil, minHeight: 48)
                .frame(minWidth: fullWidth ? nil : 84)
                .background(Theme.accent)
                .clipShape(RoundedRectangle(cornerRadius: Theme.radius))
                .overlay(RoundedRectangle(cornerRadius: Theme.radius).stroke(Theme.accent, lineWidth: 1))
                .opacity(disabled ? 0.55 : 1)
        }
        .buttonStyle(PressStyle())
        .disabled(disabled)
    }
}

/// Small panel button (`button.secondary`), 44 pt hit target.
struct SecondaryButton: View {
    let title: String
    var disabled: Bool = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Text(title)
                .font(Theme.secondaryButton)
                .foregroundStyle(Theme.text)
                .lineLimit(1)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .frame(minHeight: 44)
                .background(Theme.panel)
                .clipShape(RoundedRectangle(cornerRadius: Theme.radius))
                .overlay(RoundedRectangle(cornerRadius: Theme.radius).stroke(Theme.line, lineWidth: 1))
                .opacity(disabled ? 0.55 : 1)
        }
        .buttonStyle(PressStyle())
        .disabled(disabled)
    }
}

struct PillLabel: View {
    let text: String

    var body: some View {
        Text(text)
            .font(Theme.pill)
            .foregroundStyle(Theme.text)
            .lineLimit(1)
            .padding(.horizontal, 10)
            .padding(.vertical, 4)
            .frame(minHeight: 28)
            .background(Theme.panel)
            .overlay(Capsule().stroke(Theme.line, lineWidth: 1))
            .clipShape(Capsule())
    }
}

/// Muted status line (danger colour when `isBad`), kept at a stable height so layouts never jump.
struct StatusText: View {
    let message: String
    var isBad: Bool = false

    var body: some View {
        Text(message)
            .font(Theme.status)
            .foregroundStyle(isBad ? Theme.danger : Theme.muted)
            .frame(maxWidth: .infinity, alignment: .leading)
            .frame(minHeight: 23, alignment: .topLeading)
            .fixedSize(horizontal: false, vertical: true)
    }
}

/// Wrapping row of chips and buttons (`display: flex; flex-wrap: wrap`).
struct FlowLayout: Layout {
    var spacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0
        var widestRow: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > 0 && x + size.width > maxWidth {
                x = 0
                y += rowHeight + spacing
                rowHeight = 0
            }
            x += size.width + spacing
            widestRow = max(widestRow, x - spacing)
            rowHeight = max(rowHeight, size.height)
        }
        return CGSize(width: proposal.width ?? widestRow, height: y + rowHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX
        var y = bounds.minY
        var rowHeight: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > bounds.minX && x + size.width > bounds.maxX {
                x = bounds.minX
                y += rowHeight + spacing
                rowHeight = 0
            }
            subview.place(at: CGPoint(x: x, y: y), anchor: .topLeading, proposal: ProposedViewSize(size))
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
    }
}

struct LoadingView: View {
    var body: some View {
        ScreenContainer {
            Text("One moment")
                .font(Theme.body)
                .foregroundStyle(Theme.muted)
        }
        .accessibilityIdentifier("screen-loading")
    }
}

/// The 64 pt interview countdown ring (`svg.ring` + `.ring-text`).
struct CountdownRing: View {
    let progress: Double
    let seconds: Int

    var body: some View {
        ZStack {
            Circle()
                .stroke(Theme.line, lineWidth: 6)
            Circle()
                .trim(from: 0, to: max(0, min(1, progress)))
                .stroke(Theme.accent, style: StrokeStyle(lineWidth: 6, lineCap: .round))
                .rotationEffect(.degrees(-90))
            Text("\(seconds)")
                .font(.system(size: 15.2, weight: .bold))
                .monospacedDigit()
                .foregroundStyle(Theme.text)
                .accessibilityIdentifier("interview-timer")
        }
        .frame(width: 64, height: 64)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Time left")
    }
}
