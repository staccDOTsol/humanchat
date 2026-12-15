import XCTest
@testable import HumanChat

@MainActor
final class DoorsViewModelTests: XCTestCase {
    private func makeDoors(human: Human, configure: (FakeAPI) -> Void = { _ in }) -> (DoorsViewModel, AppModel, FakeAPI) {
        let api = FakeAPI()
        api.meResult = .success(human)
        configure(api)
        let model = AppModel(api: api, passkeys: FakePasskeys())
        let vm = DoorsViewModel(model: model)
        return (vm, model, api)
    }

    func testProvenDoorsOfferAllFourPassesAndShowReturnedTicket() async {
        let human = makeHuman(status: .proven)
        let (vm, _, api) = makeDoors(human: human) { $0.ticketResult = .success("hdr.pay.sig") }
        await vm.start()

        XCTAssertTrue(vm.isProven)
        XCTAssertFalse(vm.denied)
        XCTAssertEqual(vm.presaleStatusText, "No spot held")

        let audiences = ["zoo", "lping", "surebets", "hashfun-presale"]
        for audience in audiences {
            vm.requestTicket(audience: audience)
            let done = await waitUntil { !vm.passBusy && vm.ticket == "hdr.pay.sig" }
            XCTAssertTrue(done, "ticket request for \(audience)")
        }
        XCTAssertEqual(api.ticketAudiences, audiences)
        XCTAssertEqual(vm.ticket, "hdr.pay.sig")
        XCTAssertEqual(vm.status, "")
        XCTAssertFalse(vm.statusBad)
    }

    func testPresaleReserveAndCancelUpdateStatusAndSurviveReload() async {
        let human = makeHuman(status: .proven, presaleHeld: false)
        let (vm, _, api) = makeDoors(human: human)
        await vm.start()
        XCTAssertEqual(vm.presaleStatusText, "No spot held")

        api.presaleReserveResult = .success(true)
        vm.reservePresale()
        var done = await waitUntil { vm.presaleHeld && vm.presaleStatusText == "1 spot held" }
        XCTAssertTrue(done)
        XCTAssertEqual(api.calls.filter { $0 == "presaleReserve" }.count, 1)

        api.presaleCancelResult = .success(false)
        vm.cancelPresale()
        done = await waitUntil { !vm.presaleHeld && vm.presaleStatusText == "No spot held" }
        XCTAssertTrue(done)
        XCTAssertEqual(api.calls.filter { $0 == "presaleCancel" }.count, 1)

        // A fresh doors load reads presaleHeld from /api/me, so the held spot survives.
        let (reloaded, _, reloadedAPI) = makeDoors(human: makeHuman(status: .proven, presaleHeld: true))
        await reloaded.start()
        XCTAssertTrue(reloadedAPI.calls.contains("me"))
        XCTAssertEqual(reloaded.presaleStatusText, "1 spot held")
    }

    func testProbationIsDeniedAndCannotRequestPassesOrPresale() async {
        let human = makeHuman(status: .probation)
        let (vm, _, api) = makeDoors(human: human)
        await vm.start()

        XCTAssertFalse(vm.isProven)
        XCTAssertTrue(vm.denied)
        vm.requestTicket(audience: "zoo")
        vm.reservePresale()
        vm.cancelPresale()
        await settle()
        XCTAssertTrue(api.ticketAudiences.isEmpty)
        XCTAssertFalse(api.calls.contains("ticket"))
        XCTAssertFalse(api.calls.contains("presaleReserve"))
        XCTAssertFalse(api.calls.contains("presaleCancel"))
    }

    func testTicketErrorShowsCopy() async {
        let human = makeHuman(status: .proven)
        let (vm, _, _) = makeDoors(human: human) {
            $0.ticketResult = .failure(APIError(code: "proven_only", status: 403))
        }
        await vm.start()
        vm.requestTicket(audience: "zoo")
        let done = await waitUntil { vm.status == "This unlocks when proven." && !vm.passBusy }
        XCTAssertTrue(done)
        XCTAssertTrue(vm.statusBad)
        XCTAssertNil(vm.ticket)
    }

    func testPresaleErrorShowsCopy() async {
        let human = makeHuman(status: .proven)
        let (vm, _, _) = makeDoors(human: human) {
            $0.presaleReserveResult = .failure(APIError(code: "full", status: 409))
        }
        await vm.start()
        vm.reservePresale()
        let done = await waitUntil { vm.status == "No spots left." && !vm.presaleBusy }
        XCTAssertTrue(done)
        XCTAssertTrue(vm.statusBad)
        XCTAssertFalse(vm.presaleHeld)
    }

    func testMissingSessionRoutesToLoginAndRemovedRoutesToGone() async {
        let denied = FakeAPI()
        denied.meResult = .failure(APIError(code: "auth", status: 401))
        let loginModel = AppModel(api: denied, passkeys: FakePasskeys())
        let loginVM = DoorsViewModel(model: loginModel)
        await loginVM.start()
        XCTAssertEqual(loginModel.screen, .login)
        XCTAssertFalse(loginVM.loaded)

        let removed = makeDoors(human: makeHuman(status: .removed))
        await removed.0.start()
        XCTAssertEqual(removed.1.screen, .gone)
    }

    func testBackToChat() async {
        let (vm, model, _) = makeDoors(human: makeHuman(status: .proven))
        await vm.start()
        vm.backToChat()
        XCTAssertEqual(model.screen, .chat)
    }
}
