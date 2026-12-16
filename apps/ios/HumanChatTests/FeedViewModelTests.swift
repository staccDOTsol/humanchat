import XCTest
@testable import HumanChat

@MainActor
final class FeedViewModelTests: XCTestCase {
    private func makeFeed() -> (vm: FeedViewModel, api: FakeAPI, model: AppModel) {
        let api = FakeAPI()
        let model = AppModel(api: api, passkeys: FakePasskeys())
        let vm = FeedViewModel(model: model)
        return (vm, api, model)
    }

    func testStartLoadsFeedAndRefreshesMe() async {
        let h = makeFeed()
        let post = Post(id: 1, author: "u1", name: "Brave Fox 321", text: "hi", parts: [PostPart(mime: "text/plain", content: "hi")])
        h.api.feedResult = .success([post])
        h.api.meResult = .success(makeHuman(standing: 50, rank: 2, players: 10))
        await h.vm.start()
        defer { h.vm.leave() }
        XCTAssertTrue(h.vm.loaded)
        XCTAssertEqual(h.vm.posts, [post])
        XCTAssertEqual(h.vm.me?.standing, 50)
        XCTAssertEqual(h.model.me?.standing, 50)
        XCTAssertTrue(h.api.calls.contains("feed"))
        XCTAssertTrue(h.api.calls.contains("me"))
    }

    func testSubmitPostSendsTextPartPlusExtraPartsAndRefreshes() async {
        let h = makeFeed()
        let created = Post(id: 9, parts: [PostPart(mime: "text/plain", content: "hello"), PostPart(mime: "application/json", content: #"{"a":1}"#)])
        h.api.postFeedResult = .success(created)
        h.api.feedResult = .success([created])

        h.vm.text = "hello"
        h.vm.partMime = "application/json"
        h.vm.partContent = #"{"a":1}"#
        h.vm.addPart()
        XCTAssertEqual(h.vm.extraParts, [PostPart(mime: "application/json", content: #"{"a":1}"#)])
        XCTAssertEqual(h.vm.partMime, "")
        XCTAssertEqual(h.vm.partContent, "")

        h.vm.submitPost()
        let done = await waitUntil {
            h.api.feedPostCalls.count == 1 && h.api.calls.contains("feed") && !h.vm.busy
        }
        XCTAssertTrue(done)
        let call = try? XCTUnwrap(h.api.feedPostCalls.first)
        XCTAssertNil(call?.text)
        XCTAssertEqual(call?.parts, [
            PostPart(mime: "text/plain", content: "hello"),
            PostPart(mime: "application/json", content: #"{"a":1}"#),
        ])
        XCTAssertNil(call?.parentId)
        XCTAssertNil(call?.repostOf)
        XCTAssertNil(call?.quoteOf)
        XCTAssertEqual(h.vm.text, "")
        XCTAssertTrue(h.vm.extraParts.isEmpty)
        XCTAssertEqual(h.vm.posts, [created])
    }

    func testSubmitPostWithOnlyExtraPartsSendsNoText() async {
        let h = makeFeed()
        h.api.postFeedResult = .success(Post(id: 10))
        h.vm.partMime = "image/png"
        h.vm.partContent = "aGVsbG8="
        h.vm.addPart()
        h.vm.submitPost()
        let done = await waitUntil { h.api.feedPostCalls.count == 1 && !h.vm.busy }
        XCTAssertTrue(done)
        let call = try? XCTUnwrap(h.api.feedPostCalls.first)
        XCTAssertNil(call?.text)
        XCTAssertEqual(call?.parts, [PostPart(mime: "image/png", content: "aGVsbG8=")])
    }

    func testRemovePart() {
        let h = makeFeed()
        h.vm.extraParts = [PostPart(mime: "text/plain", content: "a"), PostPart(mime: "application/json", content: "{}")]
        h.vm.removePart(at: 0)
        XCTAssertEqual(h.vm.extraParts, [PostPart(mime: "application/json", content: "{}")])
    }

    func testSendReplyUsesParentID() async {
        let h = makeFeed()
        h.api.postFeedResult = .success(Post(id: 21, parentId: 5))
        h.vm.toggleReply(to: 5)
        XCTAssertEqual(h.vm.replyTargetId, 5)
        h.vm.replyText = "a reply"
        h.vm.sendReply(to: 5)
        let done = await waitUntil { h.api.feedPostCalls.count == 1 && !h.vm.busy }
        XCTAssertTrue(done)
        let call = try? XCTUnwrap(h.api.feedPostCalls.first)
        XCTAssertEqual(call?.text, "a reply")
        XCTAssertNil(call?.parts)
        XCTAssertEqual(call?.parentId, 5)
        XCTAssertNil(call?.repostOf)
        XCTAssertNil(call?.quoteOf)
        XCTAssertNil(h.vm.replyTargetId)
        XCTAssertEqual(h.vm.replyText, "")
    }

    func testRepostPostsRepostOfImmediately() async {
        let h = makeFeed()
        h.api.postFeedResult = .success(Post(id: 22, repostOf: 5))
        h.vm.repost(Post(id: 5))
        let done = await waitUntil { h.api.feedPostCalls.count == 1 && !h.vm.busy }
        XCTAssertTrue(done)
        let call = try? XCTUnwrap(h.api.feedPostCalls.first)
        XCTAssertNil(call?.text)
        XCTAssertNil(call?.parts)
        XCTAssertNil(call?.parentId)
        XCTAssertEqual(call?.repostOf, 5)
        XCTAssertNil(call?.quoteOf)
    }

    func testQuoteModePostsTextAndQuoteOf() async {
        let h = makeFeed()
        h.api.postFeedResult = .success(Post(id: 23, quoteOf: 5))
        let quoted = Post(id: 5, text: "original")
        h.vm.startQuote(quoted)
        XCTAssertEqual(h.vm.quoteTarget?.id, 5)
        h.vm.text = "my take"
        h.vm.submitPost()
        let done = await waitUntil { h.api.feedPostCalls.count == 1 && !h.vm.busy }
        XCTAssertTrue(done)
        let call = try? XCTUnwrap(h.api.feedPostCalls.first)
        XCTAssertEqual(call?.text, "my take")
        XCTAssertNil(call?.parts)
        XCTAssertNil(call?.parentId)
        XCTAssertNil(call?.repostOf)
        XCTAssertEqual(call?.quoteOf, 5)
        XCTAssertNil(h.vm.quoteTarget)
        XCTAssertEqual(h.vm.text, "")
    }

    func testQuoteAndReplyOnRepostTargetOriginalPost() async {
        let h = makeFeed()
        let embedded = Embed(
            id: 5,
            author: "u1",
            name: "Brave Fox 321",
            text: "original",
            at: 1000,
            parts: [PostPart(mime: "text/plain", content: "original")]
        )
        let repost = Post(
            id: 99,
            author: "u2",
            name: "Bright Lark 808",
            repostOf: 5,
            repost: embedded
        )
        XCTAssertEqual(FeedViewModel.targetId(for: repost), 5)
        XCTAssertEqual(FeedViewModel.targetId(for: Post(id: 7)), 7)

        h.api.postFeedResult = .success(Post(id: 24, quoteOf: 5))
        h.vm.startQuote(repost)
        XCTAssertEqual(h.vm.quoteTarget?.id, 5)
        XCTAssertEqual(h.vm.quoteTarget?.allParts, [PostPart(mime: "text/plain", content: "original")])
        h.vm.text = "my take"
        h.vm.submitPost()
        let done = await waitUntil { h.api.feedPostCalls.count == 1 && !h.vm.busy }
        XCTAssertTrue(done)
        let call = try? XCTUnwrap(h.api.feedPostCalls.first)
        XCTAssertEqual(call?.quoteOf, 5)
        XCTAssertNil(call?.repostOf)
    }

    func testPollingRefreshesFeedAndMe() async {
        let h = makeFeed()
        let api = h.api
        let model = h.model
        let vm = FeedViewModel(model: model, pollIntervalNs: 30_000_000)
        api.meResult = .success(makeHuman(standing: 25))
        api.feedResult = .success([])
        await vm.start()
        defer { vm.leave() }
        api.feedResult = .success([Post(id: 30)])
        api.meResult = .success(makeHuman(standing: 50, rank: 1, players: 5))
        let done = await waitUntil(timeout: 2.0) { vm.posts.first?.id == 30 && vm.me?.standing == 50 }
        XCTAssertTrue(done)
    }
}
