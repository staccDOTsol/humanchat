import SwiftUI
import UIKit

private struct FeedDisplayItem: Identifiable {
    let post: Post
    let depth: Int
    var id: Int { post.id }
}

/// The feed: multi-MIME posts, replies, reposts and quotes.
struct FeedView: View {
    @ObservedObject var model: AppModel
    @StateObject private var vm: FeedViewModel

    init(model: AppModel) {
        self.model = model
        _vm = StateObject(wrappedValue: FeedViewModel(model: model))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            header
            composer
            StatusText(message: vm.status, isBad: vm.statusBad)
                .accessibilityIdentifier("feed-msg")
            feedList
        }
        .padding(.horizontal, 16)
        .padding(.top, 8)
        .padding(.bottom, 4)
        .frame(maxWidth: 720, alignment: .leading)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("screen-feed")
        .task { await vm.start() }
        .onDisappear { vm.leave() }
    }

    private var header: some View {
        HStack(alignment: .center, spacing: 10) {
            Text("Feed")
                .font(.system(size: 22, weight: .bold))
                .foregroundStyle(Theme.text)
                .frame(minHeight: 44)
                .accessibilityIdentifier("feed-title")
                .onTapGesture { hideKeyboard() }
            Spacer(minLength: 8)
            SecondaryButton(title: "Lounge", disabled: false) {
                vm.leave()
                model.show(.chat)
            }
            .accessibilityIdentifier("feed-back")
        }
    }

    private var composer: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let quote = vm.quoteTarget {
                HStack(alignment: .center, spacing: 8) {
                    Text("Quoting")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(Theme.accent)
                    Spacer()
                    Button("Cancel") {
                        vm.cancelQuote()
                    }
                    .font(.system(size: 13))
                    .foregroundStyle(Theme.muted)
                    .frame(minHeight: 32)
                    .accessibilityIdentifier("feed-quote-cancel")
                }
                EmbedCard(embed: quote.asEmbed)
            }

            StreamField(
                text: $vm.text,
                placeholder: "Write a post",
                minHeight: 56,
                maxHeight: 120,
                isEnabled: true,
                autocapitalize: .sentences,
                maxLength: 1000,
                focusToken: 0,
                identifier: "feed-text"
            )

            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 8) {
                    TextField("type/subtype", text: $vm.partMime)
                        .font(.system(size: 14))
                        .foregroundStyle(Theme.text)
                        .tint(Theme.accent)
                        .autocorrectionDisabled()
                        .textInputAutocapitalization(.never)
                        .padding(.horizontal, 8)
                        .frame(width: 118)
                        .frame(minHeight: 40)
                        .background(Theme.bg.opacity(0.6))
                        .clipShape(RoundedRectangle(cornerRadius: 10))
                        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.line, lineWidth: 1))
                        .accessibilityIdentifier("feed-part-mime")
                    TextField("content", text: $vm.partContent)
                        .font(.system(size: 14))
                        .foregroundStyle(Theme.text)
                        .tint(Theme.accent)
                        .autocorrectionDisabled()
                        .textInputAutocapitalization(.never)
                        .padding(.horizontal, 8)
                        .frame(minHeight: 40)
                        .background(Theme.bg.opacity(0.6))
                        .clipShape(RoundedRectangle(cornerRadius: 10))
                        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.line, lineWidth: 1))
                        .accessibilityIdentifier("feed-part-content")
                }
                HStack(alignment: .center, spacing: 8) {
                    SecondaryButton(
                        title: "Add part",
                        disabled: vm.partMime.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    ) {
                        vm.addPart()
                    }
                    .accessibilityIdentifier("feed-add-part")
                    Spacer(minLength: 8)
                    PrimaryButton(title: "Post", disabled: !vm.canPost || vm.busy, fullWidth: false) {
                        vm.submitPost()
                    }
                    .accessibilityIdentifier("feed-post")
                }
            }

            if !vm.extraParts.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(Array(vm.extraParts.enumerated()), id: \.offset) { index, part in
                        HStack(spacing: 8) {
                            Text("\(part.mime) · \(part.content.utf8.count) bytes")
                                .font(.system(size: 12, design: .monospaced))
                                .foregroundStyle(Theme.muted)
                                .lineLimit(1)
                                .truncationMode(.middle)
                            Spacer(minLength: 4)
                            Button("Remove") {
                                vm.removePart(at: index)
                            }
                            .font(.system(size: 13))
                            .foregroundStyle(Theme.danger)
                            .frame(minHeight: 32)
                            .accessibilityIdentifier("feed-part-remove-\(index)")
                        }
                    }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.bg.opacity(0.4))
                .clipShape(RoundedRectangle(cornerRadius: 8))
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.panel)
        .clipShape(RoundedRectangle(cornerRadius: Theme.radius))
        .overlay(RoundedRectangle(cornerRadius: Theme.radius).stroke(Theme.line, lineWidth: 1))
    }

    private var displayItems: [FeedDisplayItem] {
        var items: [FeedDisplayItem] = []
        func visit(_ list: [Post], depth: Int) {
            for post in list {
                items.append(FeedDisplayItem(post: post, depth: depth))
                let replies = post.allReplies
                if !replies.isEmpty {
                    visit(replies, depth: depth + 1)
                }
            }
        }
        visit(vm.posts, depth: 0)
        return items
    }

    private var feedList: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                if !vm.loaded {
                    Text("One moment")
                        .font(Theme.body)
                        .foregroundStyle(Theme.muted)
                        .padding(12)
                } else if displayItems.isEmpty {
                    Text("No posts yet.")
                        .font(Theme.body)
                        .foregroundStyle(Theme.muted)
                        .padding(12)
                } else {
                    ForEach(displayItems) { item in
                        FeedPostRow(vm: vm, post: item.post, depth: item.depth)
                    }
                }
            }
            .padding(2)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .scrollDismissesKeyboard(.interactively)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("feed-list")
    }

    private func hideKeyboard() {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }
}

private struct FeedPostRow: View {
    @ObservedObject var vm: FeedViewModel
    let post: Post
    let depth: Int

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let repost = post.repost {
                Text("\(post.displayName) reposted")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(Theme.muted)
                EmbedCard(embed: repost)
            } else {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(post.displayName)
                        .font(Theme.messageName)
                        .foregroundStyle(Theme.text)
                    Spacer(minLength: 4)
                    Text(Self.timeText(post.at))
                        .font(.system(size: 12))
                        .foregroundStyle(Theme.muted)
                }
                let parts = post.allParts
                if !parts.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(Array(parts.enumerated()), id: \.offset) { _, part in
                            PostPartView(part: part)
                        }
                    }
                }
                if let quote = post.quote {
                    EmbedCard(embed: quote)
                }
            }

            let targetId = FeedViewModel.targetId(for: post)
            HStack(spacing: 6) {
                SecondaryButton(title: "Reply", disabled: false) {
                    vm.toggleReply(to: targetId)
                }
                .accessibilityIdentifier("post-reply-\(post.id)")
                SecondaryButton(title: "Repost \(post.repostCount ?? 0)", disabled: vm.busy) {
                    vm.repost(post)
                }
                .accessibilityIdentifier("post-repost-\(post.id)")
                SecondaryButton(title: "Quote", disabled: false) {
                    vm.startQuote(post)
                }
                .accessibilityIdentifier("post-quote-\(post.id)")
            }

            if vm.replyTargetId == targetId {
                HStack(spacing: 8) {
                    TextField("Write a reply", text: $vm.replyText)
                        .font(.system(size: 15))
                        .foregroundStyle(Theme.text)
                        .tint(Theme.accent)
                        .autocorrectionDisabled()
                        .submitLabel(.send)
                        .onSubmit { vm.sendReply(to: targetId) }
                        .padding(.horizontal, 10)
                        .frame(minHeight: 40)
                        .background(Theme.bg.opacity(0.6))
                        .clipShape(RoundedRectangle(cornerRadius: 10))
                        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.line, lineWidth: 1))
                        .accessibilityIdentifier("post-reply-input-\(post.id)")
                    SecondaryButton(
                        title: "Send",
                        disabled: vm.replyText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || vm.busy
                    ) {
                        vm.sendReply(to: targetId)
                    }
                    .accessibilityIdentifier("post-reply-send-\(post.id)")
                }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.panel)
        .clipShape(RoundedRectangle(cornerRadius: Theme.radius))
        .overlay(RoundedRectangle(cornerRadius: Theme.radius).stroke(Theme.line, lineWidth: 1))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("post-\(post.id)")
        .padding(.leading, CGFloat(min(depth, 4)) * 18)
    }

    private static func timeText(_ at: Double?) -> String {
        guard let at else { return "" }
        let seconds = at > 100_000_000_000 ? at / 1000 : at
        return Date(timeIntervalSince1970: seconds).formatted(date: .omitted, time: .shortened)
    }
}

/// Embedded original for reposts and quoted posts (quotes render inside a bordered box).
struct EmbedCard: View {
    let embed: Embed

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(embed.displayName)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(Theme.text)
                Spacer(minLength: 4)
                if let at = embed.at {
                    Text(Self.timeText(at))
                        .font(.system(size: 11))
                        .foregroundStyle(Theme.muted)
                }
            }
            let parts = embed.allParts
            if parts.isEmpty {
                Text("(no content)")
                    .font(.system(size: 13))
                    .foregroundStyle(Theme.muted)
            } else {
                ForEach(Array(parts.enumerated()), id: \.offset) { _, part in
                    PostPartView(part: part)
                }
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.bg.opacity(0.45))
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.line, lineWidth: 1))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("embed-\(embed.id)")
    }

    private static func timeText(_ at: Double) -> String {
        let seconds = at > 100_000_000_000 ? at / 1000 : at
        return Date(timeIntervalSince1970: seconds).formatted(date: .omitted, time: .shortened)
    }
}

private extension Post {
    var asEmbed: Embed {
        Embed(
            id: id,
            author: author ?? "",
            name: displayName,
            text: text ?? "",
            at: at,
            parts: allParts
        )
    }
}
