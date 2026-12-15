import Combine
import Foundation

/// Drives `/doors`: proven-only passes and presale spot controls from `public/app.js`.
@MainActor
final class DoorsViewModel: ObservableObject {
    @Published private(set) var human: Human?
    @Published private(set) var loaded = false
    @Published private(set) var ticket: String?
    @Published private(set) var status = ""
    @Published private(set) var statusBad = false
    @Published private(set) var passBusy = false
    @Published private(set) var presaleBusy = false

    let model: AppModel
    private let api: any HumanChatAPI

    init(model: AppModel) {
        self.model = model
        self.api = model.api
    }

    var isProven: Bool { loaded && human?.status == .proven }
    var denied: Bool { loaded && human?.status != .proven }
    var presaleHeld: Bool { human?.presaleHeld ?? false }
    var presaleStatusText: String { presaleHeld ? "1 spot held" : "No spot held" }

    func start() async {
        loaded = false
        ticket = nil
        setStatus("", bad: false)
        guard let loadedHuman = await model.loadMe() else {
            model.show(.login)
            return
        }
        if loadedHuman.status == .removed {
            model.show(.gone)
            return
        }
        human = loadedHuman
        loaded = true
    }

    func requestTicket(audience: String) {
        guard isProven, !passBusy else { return }
        passBusy = true
        setStatus("", bad: false)
        Task {
            do {
                let issued = try await api.ticket(audience: audience)
                passBusy = false
                ticket = issued
            } catch {
                passBusy = false
                setStatus(ErrorCopy.message(for: error), bad: true)
            }
        }
    }

    func reservePresale() {
        guard isProven, !presaleBusy else { return }
        presaleBusy = true
        setStatus("", bad: false)
        Task {
            do {
                let held = try await api.presaleReserve()
                presaleBusy = false
                applyPresale(held)
            } catch {
                presaleBusy = false
                setStatus(ErrorCopy.message(for: error), bad: true)
            }
        }
    }

    func cancelPresale() {
        guard isProven, !presaleBusy else { return }
        presaleBusy = true
        setStatus("", bad: false)
        Task {
            do {
                let held = try await api.presaleCancel()
                presaleBusy = false
                applyPresale(held)
            } catch {
                presaleBusy = false
                setStatus(ErrorCopy.message(for: error), bad: true)
            }
        }
    }

    func backToChat() {
        model.show(.chat)
    }

    private func applyPresale(_ held: Bool) {
        human?.presaleHeld = held
        model.me?.presaleHeld = held
    }

    private func setStatus(_ text: String, bad: Bool) {
        status = text
        statusBad = bad
    }
}
