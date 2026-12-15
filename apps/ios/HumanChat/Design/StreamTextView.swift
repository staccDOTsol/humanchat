import SwiftUI
import UIKit

/// Custom `UITextView` that refuses paste and drop, mirroring the `paste` / `drop` / `beforeinput`
/// guards in `public/app.js`. Every accepted change streams through the binding so the view model
/// can forward diffs to the server as they happen.
final class PasteBlockedTextView: UITextView {
    var onPasteBlocked: (() -> Void)?

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if NSStringFromSelector(action).lowercased().contains("paste") { return false }
        return super.canPerformAction(action, withSender: sender)
    }

    override func paste(_ sender: Any?) {
        onPasteBlocked?()
    }
}

/// SwiftUI wrapper around `PasteBlockedTextView` with an auto-growing height between `minHeight`
/// and `maxHeight`, a placeholder, optional character cap (UTF-16 units, like JS `.length`) and
/// programmatic focus requests.
struct StreamTextView: UIViewRepresentable {
    @Binding var text: String
    var placeholder: String = ""
    var minHeight: CGFloat = 44
    var maxHeight: CGFloat = 120
    var isEnabled: Bool = true
    var autocapitalize: UITextAutocapitalizationType = .sentences
    var maxLength: Int? = nil
    var focusToken: Int = 0
    var identifier: String? = nil
    var onPasteBlocked: (() -> Void)? = nil

    func makeCoordinator() -> Coordinator {
        Coordinator(self)
    }

    func makeUIView(context: Context) -> PasteBlockedTextView {
        let view = PasteBlockedTextView()
        view.delegate = context.coordinator
        view.font = UIFont.systemFont(ofSize: 17)
        view.textColor = Theme.uiText
        view.tintColor = Theme.uiAccent
        view.backgroundColor = Theme.uiPanel
        view.layer.borderColor = Theme.uiLine.cgColor
        view.layer.borderWidth = 1
        view.layer.cornerRadius = Theme.radius
        view.textContainerInset = UIEdgeInsets(top: 11, left: 10, bottom: 11, right: 10)
        view.textContainer.lineFragmentPadding = 0
        view.isScrollEnabled = true
        view.alwaysBounceVertical = false
        view.showsVerticalScrollIndicator = true
        view.autocorrectionType = .no
        view.spellCheckingType = .no
        view.smartQuotesType = .no
        view.smartDashesType = .no
        view.smartInsertDeleteType = .no
        view.autocapitalizationType = autocapitalize
        view.textDragInteraction?.isEnabled = false
        view.onPasteBlocked = { [weak coordinator = context.coordinator] in
            coordinator?.parent.onPasteBlocked?()
        }
        context.coordinator.lastFocusToken = focusToken
        view.isAccessibilityElement = true
        view.accessibilityIdentifier = identifier
        return view
    }

    func updateUIView(_ view: PasteBlockedTextView, context: Context) {
        context.coordinator.parent = self
        if view.text != text {
            view.text = text
        }
        if view.isEditable != isEnabled {
            view.isEditable = isEnabled
            view.isSelectable = isEnabled
        }
        view.alpha = isEnabled ? 1 : 0.55
        view.tintColor = isEnabled ? Theme.uiAccent : Theme.uiMuted
        view.autocapitalizationType = autocapitalize
        if let identifier, view.accessibilityIdentifier != identifier {
            view.accessibilityIdentifier = identifier
        }
        if context.coordinator.lastFocusToken != focusToken {
            context.coordinator.lastFocusToken = focusToken
            if isEnabled {
                DispatchQueue.main.async { [weak view] in
                    guard let view, view.window != nil else { return }
                    view.becomeFirstResponder()
                }
            }
        }
        view.invalidateIntrinsicContentSize()
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: PasteBlockedTextView, context: Context) -> CGSize? {
        let width = proposal.width ?? max(uiView.bounds.width, 240)
        let insets = uiView.textContainerInset
        let horizontal = insets.left + insets.right + 2
        let textWidth = max(0, width - horizontal)
        let font = uiView.font ?? UIFont.systemFont(ofSize: 17)
        let bounding = ((uiView.text ?? "") as NSString).boundingRect(
            with: CGSize(width: textWidth, height: .greatestFiniteMagnitude),
            options: [.usesLineFragmentOrigin, .usesFontLeading],
            attributes: [.font: font],
            context: nil
        )
        let contentHeight = ceil(bounding.height) + insets.top + insets.bottom + 2
        let height = min(maxHeight, max(minHeight, contentHeight))
        return CGSize(width: width, height: height)
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: StreamTextView
        var lastFocusToken: Int = -1

        init(_ parent: StreamTextView) {
            self.parent = parent
        }

        func textViewDidChange(_ textView: UITextView) {
            var value = textView.text ?? ""
            if let maxLength = parent.maxLength, value.utf16.count > maxLength {
                let clipped = Array(value.utf16.prefix(maxLength))
                value = String(utf16CodeUnits: clipped, count: clipped.count)
                textView.text = value
            }
            if value != parent.text {
                parent.text = value
            }
        }

        func textView(_ textView: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool {
            if let maxLength = parent.maxLength {
                let current = (textView.text ?? "") as NSString
                let next = current.replacingCharacters(in: range, with: text)
                if next.utf16.count > maxLength { return false }
            }
            return true
        }
    }
}

/// `StreamTextView` plus the placeholder overlay.
struct StreamField: View {
    @Binding var text: String
    var placeholder: String
    var minHeight: CGFloat = 44
    var maxHeight: CGFloat = 120
    var isEnabled: Bool = true
    var autocapitalize: UITextAutocapitalizationType = .sentences
    var maxLength: Int? = nil
    var focusToken: Int = 0
    var identifier: String? = nil
    var onPasteBlocked: (() -> Void)? = nil

    var body: some View {
        ZStack(alignment: .topLeading) {
            StreamTextView(
                text: $text,
                placeholder: placeholder,
                minHeight: minHeight,
                maxHeight: maxHeight,
                isEnabled: isEnabled,
                autocapitalize: autocapitalize,
                maxLength: maxLength,
                focusToken: focusToken,
                identifier: identifier,
                onPasteBlocked: onPasteBlocked
            )
            .frame(maxWidth: .infinity, alignment: .leading)
            if text.isEmpty && !placeholder.isEmpty {
                Text(placeholder)
                    .font(Theme.body)
                    .foregroundStyle(Theme.muted.opacity(0.85))
                    .padding(.top, 11)
                    .padding(.leading, 11)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
        }
    }
}
