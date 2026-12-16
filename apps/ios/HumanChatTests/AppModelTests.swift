import XCTest
@testable import HumanChat

@MainActor
final class AppModelTests: XCTestCase {
    func testBootWithoutSessionShowsLandingWithoutNetwork() async {
        let api = FakeAPI()
        api.hasSession = false
        api.meResult = .success(makeHuman())
        let model = AppModel(api: api, passkeys: FakePasskeys())
        XCTAssertEqual(model.screen, .loading)
        await model.boot()
        XCTAssertEqual(model.screen, .landing)
        XCTAssertTrue(api.calls.isEmpty)
    }

    func testBootWithSessionRoutesByStatus() async {
        let cases: [(Human, Screen)] = [
            (makeHuman(status: .applicant), .interview),
            (makeHuman(status: .disputed), .dispute),
            (makeHuman(status: .probation), .chat),
            (makeHuman(status: .proven), .chat),
        ]
        for (human, expected) in cases {
            let api = FakeAPI()
            api.hasSession = true
            api.meResult = .success(human)
            let model = AppModel(api: api, passkeys: FakePasskeys())
            await model.boot()
            XCTAssertEqual(model.screen, expected, "status \(human.status)")
            XCTAssertEqual(model.me, human)
        }
    }

    func testBootWithRemovedOrFailedSessionShowsLanding() async {
        let removedAPI = FakeAPI()
        removedAPI.meResult = .success(makeHuman(status: .removed))
        let removedModel = AppModel(api: removedAPI, passkeys: FakePasskeys())
        await removedModel.boot()
        XCTAssertEqual(removedModel.screen, .landing)
        XCTAssertNil(removedModel.me)

        let failedAPI = FakeAPI()
        failedAPI.meResult = .failure(APIError(code: "auth", status: 401))
        let failedModel = AppModel(api: failedAPI, passkeys: FakePasskeys())
        await failedModel.boot()
        XCTAssertEqual(failedModel.screen, .landing)
    }

    func testBootOnlyRunsOnce() async {
        let api = FakeAPI()
        api.hasSession = false
        let model = AppModel(api: api, passkeys: FakePasskeys())
        await model.boot()
        model.show(.login)
        await model.boot()
        XCTAssertEqual(model.screen, .login)
    }

    func testInviteURLHandling() {
        let model = AppModel(api: FakeAPI(), passkeys: FakePasskeys())
        model.handle(url: URL(string: "humanchat://v/abc123")!)
        XCTAssertEqual(model.screen, .join(code: "abc123"))

        model.handle(url: URL(string: "humanchat:///v/xyz789")!)
        XCTAssertEqual(model.screen, .join(code: "xyz789"))

        model.handle(url: URL(string: "humanchat://login")!)
        XCTAssertEqual(model.screen, .join(code: "xyz789"))

        model.handle(url: URL(string: "https://humanchat.fyi/v/other")!)
        XCTAssertEqual(model.screen, .join(code: "xyz789"))
    }

    func testRouteByStatus() {
        let model = AppModel(api: FakeAPI(), passkeys: FakePasskeys())
        model.routeByStatus(.removed)
        XCTAssertEqual(model.screen, .gone)
        model.routeByStatus(.applicant)
        XCTAssertEqual(model.screen, .interview)
        model.routeByStatus(.disputed)
        XCTAssertEqual(model.screen, .dispute)
        model.routeByStatus(.probation)
        XCTAssertEqual(model.screen, .chat)
        model.routeByStatus(.proven)
        XCTAssertEqual(model.screen, .chat)
    }

    func testDoorsScreenCanBeShownFromChat() {
        let model = AppModel(api: FakeAPI(), passkeys: FakePasskeys())
        model.show(.doors)
        XCTAssertEqual(model.screen, .doors)
    }

    func testFeedScreenCanBeShownAndBackToChat() {
        let model = AppModel(api: FakeAPI(), passkeys: FakePasskeys())
        model.show(.chat)
        model.show(.feed)
        XCTAssertEqual(model.screen, .feed)
        model.show(.chat)
        XCTAssertEqual(model.screen, .chat)
    }
}
