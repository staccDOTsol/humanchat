import AuthenticationServices
import Foundation
import UIKit

enum PasskeyError: Error, Equatable {
    case cancelled
    case failed
    case invalidResponse
}

@MainActor
protocol PasskeyProviding: AnyObject {
    func register(
        challenge: String,
        userName: String,
        userID: String,
        excludeCredentials: [CredentialDescriptorJSON]
    ) async throws -> RegistrationPayload

    func assert(
        challenge: String,
        allowedCredentials: [CredentialDescriptorJSON]
    ) async throws -> AuthenticationPayload
}

/// Platform passkey ceremonies through AuthenticationServices, replacing `navigator.credentials`
/// from the web UI. The credentials are scoped to `relyingPartyID` (`humanchat.fyi`), which must
/// be associated with this app through the `webcredentials:` entitlement and the domain's
/// `apple-app-site-association` file.
@MainActor
final class PasskeyClient: NSObject, PasskeyProviding {
    let relyingPartyID: String
    private var activeController: ASAuthorizationController?
    private var activeContinuation: CheckedContinuation<ASAuthorization, Error>?

    init(relyingPartyID: String) {
        self.relyingPartyID = relyingPartyID
        super.init()
    }

    func register(
        challenge: String,
        userName: String,
        userID: String,
        excludeCredentials: [CredentialDescriptorJSON]
    ) async throws -> RegistrationPayload {
        guard let challengeData = Base64URL.decode(challenge),
              let userData = Base64URL.decode(userID) else {
            throw PasskeyError.invalidResponse
        }
        let provider = ASAuthorizationPlatformPublicKeyCredentialProvider(relyingPartyIdentifier: relyingPartyID)
        let request = provider.createCredentialRegistrationRequest(challenge: challengeData, name: userName, userID: userData)
        request.userVerificationPreference = .required
        request.attestationPreference = .none
        let excluded = excludeCredentials.compactMap { descriptor -> ASAuthorizationPlatformPublicKeyCredentialDescriptor? in
            guard let id = Base64URL.decode(descriptor.id) else { return nil }
            return ASAuthorizationPlatformPublicKeyCredentialDescriptor(credentialID: id)
        }
        if #available(iOS 17.4, *), !excluded.isEmpty {
            request.excludedCredentials = excluded
        }

        let authorization = try await perform([request])
        guard let credential = authorization.credential as? ASAuthorizationPlatformPublicKeyCredentialRegistration,
              let attestation = credential.rawAttestationObject else {
            throw PasskeyError.invalidResponse
        }
        let id = Base64URL.encode(credential.credentialID)
        return RegistrationPayload(
            id: id,
            rawId: id,
            type: "public-key",
            clientExtensionResults: [:],
            authenticatorAttachment: "platform",
            response: RegistrationPayload.Response(
                clientDataJSON: Base64URL.encode(credential.rawClientDataJSON),
                attestationObject: Base64URL.encode(attestation),
                transports: ["internal", "hybrid"]
            )
        )
    }

    func assert(
        challenge: String,
        allowedCredentials: [CredentialDescriptorJSON]
    ) async throws -> AuthenticationPayload {
        guard let challengeData = Base64URL.decode(challenge) else {
            throw PasskeyError.invalidResponse
        }
        let provider = ASAuthorizationPlatformPublicKeyCredentialProvider(relyingPartyIdentifier: relyingPartyID)
        let request = provider.createCredentialAssertionRequest(challenge: challengeData)
        request.userVerificationPreference = .required
        let allowed = allowedCredentials.compactMap { descriptor -> ASAuthorizationPlatformPublicKeyCredentialDescriptor? in
            guard let id = Base64URL.decode(descriptor.id) else { return nil }
            return ASAuthorizationPlatformPublicKeyCredentialDescriptor(credentialID: id)
        }
        request.allowedCredentials = allowed

        let authorization = try await perform([request])
        guard let credential = authorization.credential as? ASAuthorizationPlatformPublicKeyCredentialAssertion else {
            throw PasskeyError.invalidResponse
        }
        let id = Base64URL.encode(credential.credentialID)
        let userHandle: String?
        if let rawUserID = credential.userID, !rawUserID.isEmpty {
            userHandle = Base64URL.encode(rawUserID)
        } else {
            userHandle = nil
        }
        return AuthenticationPayload(
            id: id,
            rawId: id,
            type: "public-key",
            clientExtensionResults: [:],
            authenticatorAttachment: "platform",
            response: AuthenticationPayload.Response(
                clientDataJSON: Base64URL.encode(credential.rawClientDataJSON),
                authenticatorData: Base64URL.encode(credential.rawAuthenticatorData),
                signature: Base64URL.encode(credential.signature),
                userHandle: userHandle
            )
        )
    }

    private func perform(_ requests: [ASAuthorizationRequest]) async throws -> ASAuthorization {
        if let pending = activeContinuation {
            activeContinuation = nil
            pending.resume(throwing: PasskeyError.cancelled)
        }
        let controller = ASAuthorizationController(authorizationRequests: requests)
        controller.delegate = self
        controller.presentationContextProvider = self
        activeController = controller
        return try await withCheckedThrowingContinuation { continuation in
            activeContinuation = continuation
            controller.performRequests()
        }
    }

    private func finish(_ result: Result<ASAuthorization, Error>) {
        let continuation = activeContinuation
        activeContinuation = nil
        activeController = nil
        continuation?.resume(with: result)
    }
}

extension PasskeyClient: ASAuthorizationControllerDelegate {
    func authorizationController(controller: ASAuthorizationController, didCompleteWithAuthorization authorization: ASAuthorization) {
        finish(.success(authorization))
    }

    func authorizationController(controller: ASAuthorizationController, didCompleteWithError error: Error) {
        if let authError = error as? ASAuthorizationError, authError.code == .canceled {
            finish(.failure(PasskeyError.cancelled))
        } else {
            finish(.failure(PasskeyError.failed))
        }
    }
}

extension PasskeyClient: ASAuthorizationControllerPresentationContextProviding {
    func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        if let key = scenes.flatMap({ $0.windows }).first(where: { $0.isKeyWindow }) {
            return key
        }
        if let first = scenes.flatMap({ $0.windows }).first {
            return first
        }
        return ASPresentationAnchor()
    }
}
