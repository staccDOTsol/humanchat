import Combine
import Foundation

/// Drives the feed: loading, multi-MIME composing, inline replies, reposts, quotes,
/// a 15 s feed refresh and a 15 s `/api/me` poll while the screen is visible.
@MainActor
final class FeedViewModel: ObservableObject {
    @Published private(set) var posts: [Post] = []
    @Published private(set) var loaded = false
    @Published private(set) var busy = false
    @Published private(set) var status = ""
    @Published private(set) var statusBad = false
    @Published private(set) var me: Human?

    @Published var text = ""
    @Published var extraParts: [PostPart] = []
    @Published var partMime = ""
    @Published var partContent = ""
    @Published var replyTargetId: Int?
    @Published var replyText = ""
    @Published var quoteTarget: Post?

    let model: AppModel
    private let api: any HumanChatAPI
    private let pollIntervalNs: UInt64
    private var pollTask: Task<Void, Never>?

    init(model: AppModel, pollIntervalNs: UInt64 = 15_000_000_000) {
        self.model = model
        self.api = model.api
        self.pollIntervalNs = pollIntervalNs
    }

    // MARK: - Lifecycle

    func start() async {
        await refreshFeed(silent: false)
        await refreshMe()
        startPolling()
    }

    func leave() {
        pollTask?.cancel()
        pollTask = nil
    }

    private func startPolling() {
        pollTask?.cancel()
        let interval = pollIntervalNs
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: interval)
                guard !Task.isCancelled else { return }
                guard let self else { return }
                await self.refreshFeed(silent: true)
                await self.refreshMe()
            }
        }
    }

    @discardableResult
    func refreshFeed(silent: Bool = true) async -> Bool {
        do {
            let fetched = try await api.feed()
            posts = fetched
            loaded = true
            if !silent { setStatus("", bad: false) }
            return true
        } catch {
            loaded = true
            if !silent { setStatus(ErrorCopy.message(for: error), bad: true) }
            return false
        }
    }

    @discardableResult
    func refreshMe() async -> Human? {
        do {
            let human = try await api.me()
            me = human
            model.me = human
            return human
        } catch {
            return nil
        }
    }

    // MARK: - Composer helpers

    var canPost: Bool {
        if quoteTarget != nil { return true }
        if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return true }
        return !extraParts.isEmpty
    }

    func addPart() {
        let mime = partMime.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !mime.isEmpty else { return }
        extraParts.append(PostPart(mime: mime, content: partContent))
        partMime = ""
        partContent = ""
    }

    func removePart(at index: Int) {
        guard extraParts.indices.contains(index) else { return }
        extraParts.remove(at: index)
    }

    private func clearComposer() {
        text = ""
        extraParts = []
        partMime = ""
        partContent = ""
        quoteTarget = nil
    }

    // MARK: - Actions

    func submitPost() {
        guard !busy else { return }
        if let quote = quoteTarget {
            let bodyText = text.isEmpty ? nil : text
            let bodyParts: [PostPart]? = extraParts.isEmpty ? nil : extraParts
            busy = true
            Task {
                do {
                    _ = try await api.postFeed(
                        text: bodyText,
                        parts: bodyParts,
                        parentId: nil,
                        repostOf: nil,
                        quoteOf: quote.id
                    )
                    busy = false
                    clearComposer()
                    setStatus("", bad: false)
                    await refreshFeed(silent: true)
                } catch {
                    busy = false
                    setStatus(ErrorCopy.message(for: error), bad: true)
                }
            }
            return
        }

        var parts: [PostPart] = []
        if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            parts.append(PostPart(mime: "text/plain", content: text))
        }
        parts.append(contentsOf: extraParts)
        guard !parts.isEmpty else { return }
        busy = true
        Task {
            do {
                _ = try await api.postFeed(
                    text: nil,
                    parts: parts,
                    parentId: nil,
                    repostOf: nil,
                    quoteOf: nil
                )
                busy = false
                clearComposer()
                setStatus("", bad: false)
                await refreshFeed(silent: true)
            } catch {
                busy = false
                setStatus(ErrorCopy.message(for: error), bad: true)
            }
        }
    }

    func toggleReply(to postId: Int) {
        if replyTargetId == postId {
            replyTargetId = nil
            replyText = ""
        } else {
            replyTargetId = postId
            replyText = ""
        }
    }

    func sendReply(to postId: Int) {
        let trimmed = replyText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !busy else { return }
        let content = replyText
        busy = true
        Task {
            do {
                _ = try await api.postFeed(
                    text: content,
                    parts: nil,
                    parentId: postId,
                    repostOf: nil,
                    quoteOf: nil
                )
                busy = false
                replyText = ""
                replyTargetId = nil
                setStatus("", bad: false)
                await refreshFeed(silent: true)
            } catch {
                busy = false
                setStatus(ErrorCopy.message(for: error), bad: true)
            }
        }
    }

    func repost(_ post: Post) {
        guard !busy else { return }
        busy = true
        Task {
            do {
                _ = try await api.postFeed(
                    text: nil,
                    parts: nil,
                    parentId: nil,
                    repostOf: post.id,
                    quoteOf: nil
                )
                busy = false
                setStatus("", bad: false)
                await refreshFeed(silent: true)
            } catch {
                busy = false
                setStatus(ErrorCopy.message(for: error), bad: true)
            }
        }
    }

    static func targetId(for post: Post) -> Int {
        post.repostOf ?? post.id
    }

    func startQuote(_ post: Post) {
        guard let repostOf = post.repostOf else {
            quoteTarget = post
            return
        }
        if let embedded = post.repost {
            quoteTarget = Post(
                id: repostOf,
                author: embedded.author,
                name: embedded.name,
                text: embedded.text,
                at: embedded.at,
                parts: embedded.parts
            )
        } else {
            quoteTarget = Post(id: repostOf)
        }
    }

    func cancelQuote() {
        quoteTarget = nil
    }

    private func setStatus(_ value: String, bad: Bool) {
        status = value
        statusBad = bad
    }
}
