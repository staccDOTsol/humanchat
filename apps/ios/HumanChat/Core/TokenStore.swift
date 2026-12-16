import Foundation
import Security

/// Storage for the value of the server's `__Host-hc` session cookie.
protocol SessionTokenStore: AnyObject {
    var token: String? { get set }
}

final class InMemoryTokenStore: SessionTokenStore {
    var token: String?

    init(token: String? = nil) {
        self.token = token
    }
}

/// Keychain-backed session token storage. Nothing is ever logged or written to disk in the clear.
final class KeychainSessionTokenStore: SessionTokenStore {
    private let service: String
    private let account: String
    /// Used only when the process cannot reach the Keychain (for example an unsigned
    /// simulator test host); a successful Keychain write/read always takes precedence.
    private var memoryFallback: String?

    init(service: String = "fyi.humanchat.app.session", account: String = "session") {
        self.service = service
        self.account = account
    }

    var token: String? {
        get {
            let query: [String: Any] = [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: service,
                kSecAttrAccount as String: account,
                kSecReturnData as String: true,
                kSecMatchLimit as String: kSecMatchLimitOne,
            ]
            var item: CFTypeRef?
            let status = SecItemCopyMatching(query as CFDictionary, &item)
            if status == errSecSuccess,
               let data = item as? Data,
               let value = String(data: data, encoding: .utf8),
               !value.isEmpty {
                return value
            }
            return memoryFallback
        }
        set {
            let key: [String: Any] = [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: service,
                kSecAttrAccount as String: account,
            ]
            SecItemDelete(key as CFDictionary)
            guard let value = newValue, !value.isEmpty, let data = value.data(using: .utf8) else {
                memoryFallback = nil
                return
            }
            var add = key
            add[kSecValueData as String] = data
            add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            let status = SecItemAdd(add as CFDictionary, nil)
            memoryFallback = status == errSecSuccess ? nil : value
        }
    }
}
