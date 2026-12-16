import SwiftUI

/// `/chat`: lounge opens straight away. Standing is the only visible number.
struct ChatView: View {
    @ObservedObject var model: AppModel
    @StateObject private var vm: ChatViewModel
    @FocusState private var nameFieldFocused: Bool

    init(model: AppModel) {
        self.model = model
        _vm = StateObject(wrappedValue: ChatViewModel(model: model))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            header
            actions
            if let link = vm.inviteLink {
                invitePanel(link)
            }
            if vm.nameRowVisible {
                namePanel
            }
            advancedSection
            messageList
            composer
            StatusText(message: vm.status, isBad: vm.statusBad)
                .accessibilityIdentifier("chat-msg")
        }
        .padding(.horizontal, 16)
        .padding(.top, 8)
        .padding(.bottom, 4)
        .frame(maxWidth: 720, alignment: .leading)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("screen-chat")
        .task { await vm.start() }
        .onDisappear { vm.leave() }
    }

    private var header: some View {
        HStack(alignment: .center, spacing: 12) {
            HStack(spacing: 8) {
                Text(vm.name)
                    .font(.system(size: 17, weight: .bold))
                    .foregroundStyle(Theme.text)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .accessibilityIdentifier("chat-name")
                PillLabel(text: vm.room)
                    .accessibilityIdentifier("chat-room")
            }
            Spacer(minLength: 8)
            HStack(alignment: .top, spacing: 14) {
                VStack(alignment: .trailing, spacing: 4) {
                    Text("\(vm.standing)")
                        .font(Theme.score)
                        .foregroundStyle(Theme.accent)
                        .accessibilityIdentifier("chat-standing")
                    if let rankText = vm.rankText {
                        Text(rankText)
                            .font(Theme.scoreLabel)
                            .foregroundStyle(Theme.muted)
                            .accessibilityIdentifier("chat-rank")
                    } else {
                        Text("RANKING")
                            .font(Theme.scoreLabel)
                            .tracking(0.96)
                            .foregroundStyle(Theme.muted)
                    }
                }
                VStack(alignment: .trailing, spacing: 4) {
                    Text("\(vm.power)")
                        .font(Theme.score)
                        .foregroundStyle(Theme.accent)
                        .accessibilityIdentifier("chat-power")
                    Text("POWER")
                        .font(Theme.scoreLabel)
                        .tracking(0.96)
                        .foregroundStyle(Theme.muted)
                }
            }
        }
    }

    private var actions: some View {
        FlowLayout(spacing: 8) {
            SecondaryButton(title: "Feed", disabled: false) {
                model.show(.feed)
            }
            .accessibilityIdentifier("open-feed")
            if vm.doorsVisible {
                SecondaryButton(title: "Doors", disabled: false) {
                    model.show(.doors)
                }
                .accessibilityIdentifier("nav-doors")
            }
            if vm.reauthVisible {
                SecondaryButton(title: "Verify again", disabled: vm.reauthBusy) {
                    vm.reauth()
                }
                .accessibilityIdentifier("chat-reauth-btn")
            }
            SecondaryButton(title: vm.presaleButtonTitle, disabled: vm.presaleDisabled) {
                vm.togglePresale()
            }
            .accessibilityIdentifier("chat-presale-btn")
            .accessibilityHint(vm.me?.status != .proven ? "Unlocks when proven" : "")

            PillLabel(text: vm.presaleStateText)
                .frame(minHeight: 44)
                .accessibilityIdentifier("chat-presale-state")

            HStack(spacing: 6) {
                VStack(spacing: 2) {
                    TextField("1", text: $vm.inviteUsesText)
                        .keyboardType(.numberPad)
                        .multilineTextAlignment(.center)
                        .font(Theme.secondaryButton)
                        .foregroundStyle(Theme.text)
                        .tint(Theme.accent)
                        .frame(width: 56)
                        .frame(minHeight: 44)
                        .background(Theme.panel)
                        .clipShape(RoundedRectangle(cornerRadius: Theme.radius))
                        .overlay(RoundedRectangle(cornerRadius: Theme.radius).stroke(Theme.line, lineWidth: 1))
                        .accessibilityLabel("Invite uses")
                        .accessibilityIdentifier("invite-uses")
                    Text("Uses")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(Theme.muted)
                        .accessibilityIdentifier("invite-uses-label")
                }
                SecondaryButton(title: "Invite a friend", disabled: vm.vouchDisabled) {
                    vm.makeInvite()
                }
                .accessibilityIdentifier("chat-vouch-btn")
                .accessibilityHint(vm.vouchHint ?? "")
            }

            SecondaryButton(title: vm.nameEditTitle, disabled: vm.nameEditDisabled) {
                vm.toggleNameRow()
            }
            .accessibilityIdentifier("chat-name-edit-btn")

            SecondaryButton(title: "Sign out", disabled: false) {
                vm.logout()
            }
            .accessibilityIdentifier("chat-logout-btn")
        }
    }

    private func invitePanel(_ link: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Invite link")
                .font(Theme.label)
                .foregroundStyle(Theme.muted)
            Text(link)
                .font(Theme.body)
                .foregroundStyle(Theme.text)
                .textSelection(.enabled)
                .padding(.horizontal, 12)
                .padding(.vertical, 11)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .background(Theme.panel)
                .clipShape(RoundedRectangle(cornerRadius: Theme.radius))
                .overlay(RoundedRectangle(cornerRadius: Theme.radius).stroke(Theme.line, lineWidth: 1))
                .accessibilityIdentifier("chat-vouch-link")
            Text(vm.inviteUsesLabel)
                .font(.footnote)
                .foregroundStyle(Theme.muted)
                .accessibilityIdentifier("chat-vouch-uses")
        }
    }

    private var advancedSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            SecondaryButton(title: "Advanced", disabled: false) {
                vm.toggleAdvanced()
            }
            .accessibilityIdentifier("advanced-toggle")
            if vm.advancedOpen {
                VStack(alignment: .leading, spacing: 8) {
                    advancedRow(title: "Fork") {
                        Text(vm.advancedForkText)
                            .font(.system(size: 13, weight: .regular, design: .monospaced))
                            .foregroundStyle(Theme.text)
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .accessibilityIdentifier("advanced-fork")
                    }
                    advancedRow(title: "Balance") {
                        Text(vm.advanced?.balance ?? "—")
                            .font(.system(size: 13, weight: .semibold, design: .monospaced))
                            .foregroundStyle(Theme.text)
                            .lineLimit(1)
                            .accessibilityIdentifier("advanced-balance")
                    }
                    advancedRow(title: "Vouches") {
                        Text(vm.advancedVouchesText)
                            .font(.system(size: 13))
                            .foregroundStyle(Theme.text)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityIdentifier("advanced-vouches")
                    }
                    advancedRow(title: "Slashes") {
                        Text("\(vm.advanced?.slashes.count ?? 0)")
                            .font(.system(size: 13, weight: .semibold, design: .monospaced))
                            .foregroundStyle(Theme.text)
                            .accessibilityIdentifier("advanced-slashes")
                    }
                    if let error = vm.advancedError {
                        Text(error)
                            .font(.footnote)
                            .foregroundStyle(Theme.danger)
                    }
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.panel)
                .clipShape(RoundedRectangle(cornerRadius: Theme.radius))
                .overlay(RoundedRectangle(cornerRadius: Theme.radius).stroke(Theme.line, lineWidth: 1))
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("advanced-panel")
            }
        }
    }

    private func advancedRow<Content: View>(title: String, @ViewBuilder content: () -> Content) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Text(title)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(Theme.muted)
                .frame(width: 64, alignment: .leading)
            content()
        }
    }

    private var namePanel: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("New name")
                .font(Theme.label)
                .foregroundStyle(Theme.muted)
            HStack(spacing: 8) {
                TextField("Calm Otter 123", text: $vm.newName)
                    .font(Theme.body)
                    .foregroundStyle(Theme.text)
                    .tint(Theme.accent)
                    .autocorrectionDisabled()
                    .textInputAutocapitalization(.words)
                    .submitLabel(.done)
                    .onSubmit { vm.saveName() }
                    .focused($nameFieldFocused)
                    .padding(.horizontal, 12)
                    .frame(minHeight: 44)
                    .background(Theme.panel)
                    .clipShape(RoundedRectangle(cornerRadius: Theme.radius))
                    .overlay(RoundedRectangle(cornerRadius: Theme.radius).stroke(Theme.line, lineWidth: 1))
                    .accessibilityIdentifier("chat-new-name")
                SecondaryButton(title: "Save name") {
                    vm.saveName()
                }
                .accessibilityIdentifier("chat-save-name-btn")
            }
        }
        .onAppear { nameFieldFocused = true }
    }

    private var messageList: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    ForEach(vm.messages) { message in
                        MessageRow(
                            message: message,
                            canFlag: vm.canFlag && message.author != vm.me?.id,
                            flagged: vm.flaggedIds.contains(message.id),
                            flagBusy: vm.flagBusyIds.contains(message.id),
                            onFlag: { vm.flag(message) }
                        )
                        .id(message.id)
                    }
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(Theme.panel)
            .clipShape(RoundedRectangle(cornerRadius: Theme.radius))
            .overlay(RoundedRectangle(cornerRadius: Theme.radius).stroke(Theme.line, lineWidth: 1))
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("chat-messages")
            .accessibilityLabel("Messages")
            .onChange(of: vm.messages.last?.id) { _, newValue in
                guard let newValue else { return }
                proxy.scrollTo(newValue, anchor: .bottom)
            }
        }
        .frame(minHeight: 72)
    }

    private var composer: some View {
        HStack(alignment: .bottom, spacing: 8) {
            StreamField(
                text: Binding(get: { vm.input }, set: { vm.userEdited($0) }),
                placeholder: "Say something",
                minHeight: 48,
                maxHeight: 120,
                isEnabled: vm.inputEnabled,
                autocapitalize: .sentences,
                maxLength: 500,
                focusToken: 0,
                identifier: "chat-input",
                onPasteBlocked: { vm.pasteBlocked() }
            )
            PrimaryButton(title: "Send", disabled: !vm.sendEnabled, fullWidth: false) {
                vm.sendMessage()
            }
            .accessibilityIdentifier("chat-send-btn")
        }
    }
}

struct MessageRow: View {
    let message: ChatMessage
    let canFlag: Bool
    let flagged: Bool
    let flagBusy: Bool
    let onFlag: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 8) {
                Text(message.name)
                    .font(Theme.messageName)
                    .foregroundStyle(Theme.muted)
                    .accessibilityIdentifier("chat-message-name")
                if canFlag {
                    Button(action: onFlag) {
                        Text(flagged ? "Flagged" : "Flag")
                            .font(Theme.flag)
                            .foregroundStyle(Theme.muted)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 4)
                            .frame(minWidth: 44, minHeight: 44)
                            .background(Theme.panel)
                            .clipShape(Capsule())
                            .overlay(Capsule().stroke(Theme.line, lineWidth: 1))
                            .opacity(flagBusy || flagged ? 0.55 : 1)
                    }
                    .buttonStyle(PressStyle())
                    .disabled(flagBusy || flagged)
                    .accessibilityIdentifier("chat-flag-btn-\(message.id)")
                }
            }
            Text(message.text)
                .font(Theme.body)
                .foregroundStyle(Theme.text)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityIdentifier("chat-message-text")
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat-message")
    }
}
