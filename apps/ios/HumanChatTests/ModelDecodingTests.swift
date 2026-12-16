import XCTest
@testable import HumanChat

final class ModelDecodingTests: XCTestCase {
    private let decoder = JSONDecoder()

    func testHumanDecodesOptionalPowerRankAndStake() throws {
        let json = """
        {"id":"h1","name":"Calm Otter 123","nameEdited":false,"status":"proven","standing":25,"freshUntil":9999999999000,"fresh":true,"presaleHeld":false,"frozen":false,"power":4,"vouchStake":25,"rank":3,"players":128}
        """
        let human = try decoder.decode(Human.self, from: Data(json.utf8))
        XCTAssertEqual(human.power, 4)
        XCTAssertEqual(human.vouchStake, 25)
        XCTAssertEqual(human.rank, 3)
        XCTAssertEqual(human.players, 128)
        XCTAssertEqual(human.resolvedPower, 4)
    }

    func testHumanMissingNewFieldsDecodesAsNil() throws {
        let human = try decoder.decode(Human.self, from: Data(sampleHumanJSON.utf8))
        XCTAssertNil(human.power)
        XCTAssertNil(human.vouchStake)
        XCTAssertNil(human.rank)
        XCTAssertNil(human.players)
        XCTAssertEqual(human.standing, 25)
    }

    func testPowerFallbackUsesStandingOver25Floor() {
        XCTAssertEqual(makeHuman(standing: 0).resolvedPower, 0)
        XCTAssertEqual(makeHuman(standing: 24).resolvedPower, 0)
        XCTAssertEqual(makeHuman(standing: 25).resolvedPower, 1)
        XCTAssertEqual(makeHuman(standing: 74).resolvedPower, 2)
        XCTAssertEqual(makeHuman(standing: 60, power: 7).resolvedPower, 7)
        XCTAssertEqual(makeHuman(standing: 60, power: -3).resolvedPower, 0)
        XCTAssertEqual(makeHuman(standing: 100, vouchStake: 50).resolvedPower, 2)
    }

    func testPostDecodesTolerantlyWithNestedRepliesEmbedsAndParts() throws {
        let json = """
        {
          "id": 12,
          "author": "u1",
          "name": "Brave Fox 321",
          "text": "hello",
          "at": 1767225300000,
          "parts": [{"mime": "text/plain", "content": "hello"}, {"mime": "application/json", "content": "{}"}],
          "replies": [
            {"id": 13, "author": "u2", "name": "Bright Lark 808", "text": "reply", "parentId": 12}
          ],
          "repostOf": 9,
          "quoteOf": 8,
          "repost": {"id": 9, "author": "u3", "name": "Calm Heron 512", "text": "orig", "at": 1767225200000, "parts": []},
          "quote": {"id": 8, "author": "u4", "name": "Steady Finch 305", "text": "quoted", "at": 1767225100000, "parts": [{"mime": "text/plain", "content": "quoted"}]},
          "repostCount": 2
        }
        """
        let post = try decoder.decode(Post.self, from: Data(json.utf8))
        XCTAssertEqual(post.id, 12)
        XCTAssertEqual(post.author, "u1")
        XCTAssertEqual(post.name, "Brave Fox 321")
        XCTAssertEqual(post.text, "hello")
        XCTAssertEqual(post.at, 1_767_225_300_000)
        XCTAssertEqual(post.parts?.count, 2)
        XCTAssertEqual(post.parts?.first, PostPart(mime: "text/plain", content: "hello"))
        XCTAssertEqual(post.replies?.first?.id, 13)
        XCTAssertEqual(post.replies?.first?.parentId, 12)
        XCTAssertEqual(post.repostOf, 9)
        XCTAssertEqual(post.quoteOf, 8)
        XCTAssertEqual(post.repost?.id, 9)
        XCTAssertEqual(post.quote?.parts.first?.content, "quoted")
        XCTAssertEqual(post.repostCount, 2)
    }

    func testPostOnlyRequiresID() throws {
        let post = try decoder.decode(Post.self, from: Data(#"{"id":1}"#.utf8))
        XCTAssertEqual(post.id, 1)
        XCTAssertNil(post.author)
        XCTAssertNil(post.parts)
        XCTAssertNil(post.replies)
        XCTAssertNil(post.repost)
        XCTAssertNil(post.quote)
        XCTAssertNil(post.repostCount)
        XCTAssertEqual(post.allParts, [])
    }

    func testPostPartsTolerateMissingFields() throws {
        let post = try decoder.decode(Post.self, from: Data(#"{"id":2,"parts":[{"mime":"text/plain"}]}"#.utf8))
        XCTAssertEqual(post.parts, [PostPart(mime: "text/plain", content: "")])
    }

    func testAdvancedDecodesForkBalanceVouchesSlashesAndStatus() throws {
        let json = """
        {"ok":true,"fork":{"commitment":"abcdef123456","status":"active"},"balance":120,"vouches":{"created":3,"used":1,"unused":2,"expired":0},"slashes":{"count":1,"rows":[{"id":"s1"}]},"humanStatus":"proven"}
        """
        let info = try decoder.decode(AdvancedInfo.self, from: Data(json.utf8))
        XCTAssertEqual(info.fork?.status, "active")
        XCTAssertEqual(info.fork?.commitment, "abcdef123456")
        XCTAssertEqual(info.balance, "120")
        XCTAssertEqual(info.vouches, VouchesSummary(created: 3, used: 1, unused: 2, expired: 0))
        XCTAssertEqual(info.slashes.count, 1)
        XCTAssertEqual(info.slashes.rows.count, 1)
        XCTAssertEqual(info.humanStatus, .proven)
    }

    func testAdvancedForkTextNeverSaysNoneYet() {
        let present = AdvancedCopy.forkText(
            fork: ForkInfo(commitment: "abc123", status: "active"),
            humanStatus: .proven
        )
        XCTAssertEqual(present, "active abc123")

        let statuses: [HumanStatus?] = [nil, .applicant, .probation, .proven, .disputed, .removed]
        var nullForkTexts: [String] = []
        for status in statuses {
            let text = AdvancedCopy.forkText(fork: nil, humanStatus: status)
            XCTAssertEqual(text, "Minting")
            nullForkTexts.append(text)
        }

        let all = [
            present,
            AdvancedCopy.forkText(fork: ForkInfo(commitment: "", status: ""), humanStatus: nil),
        ] + nullForkTexts
        for text in all {
            XCTAssertNotEqual(text.lowercased(), "none yet")
            XCTAssertFalse(text.lowercased().contains("none yet"))
            XCTAssertFalse(text.isEmpty)
        }
    }
}
