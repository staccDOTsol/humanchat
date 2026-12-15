import { describe, expect, it } from "vitest";
import {
  authenticationOptions, challengeFromResponse, registrationOptions,
  verifyAuthentication, verifyRegistration,
} from "../src/webauthn";
import { makeAuthenticator } from "./helpers";

const env = { RP_ID: "humanchat.fyi", ORIGIN: "https://humanchat.fyi" };

describe("WebAuthn", () => {
  it("requests user verification with RP ID and single-use challenge material", async () => {
    const reg = await registrationOptions(env, "human-1", "Calm Otter 001", ["cred-existing"]);
    expect(reg.rp.id).toBe("humanchat.fyi");
    expect(reg.rp.name).toBe("humanchat");
    expect(reg.authenticatorSelection.userVerification).toBe("required");
    expect(reg.excludeCredentials[0].id).toBe("cred-existing");
    expect(typeof reg.challenge).toBe("string");
    expect(reg.challenge.length).toBeGreaterThan(16);

    const auth = await authenticationOptions(env, ["cred-1"]);
    expect(auth.rpId).toBe("humanchat.fyi");
    expect(auth.userVerification).toBe("required");
    expect(auth.allowCredentials[0].id).toBe("cred-1");
    expect(auth.challenge).not.toBe(reg.challenge);
  });

  it("extracts the challenge from clientDataJSON and rejects junk", () => {
    const auth = makeAuthenticator("cred-extract");
    const resp = auth.registration({ challenge: "fresh-challenge" });
    expect(challengeFromResponse(resp)).toBe("fresh-challenge");
    expect(challengeFromResponse({ response: { clientDataJSON: "!!!" } } as any)).toBeNull();
    expect(challengeFromResponse({} as any)).toBeNull();
  });

  it("verifies a real registration response and stores base64url key material", async () => {
    const auth = makeAuthenticator("cred-real-1");
    const challenge = "reg-challenge-1";
    const response = auth.registration({ challenge });
    const out = await verifyRegistration(env, response, challenge);
    expect(out.credentialId).toBe(auth.credentialId);
    expect(typeof out.publicKey).toBe("string");
    expect(out.counter).toBe(0);
  });

  it("rejects registration with wrong challenge, origin, RP, missing user verification or wrong type", async () => {
    const auth = makeAuthenticator("cred-real-2");
    const challenge = "reg-challenge-2";
    const good = auth.registration({ challenge });
    await expect(verifyRegistration(env, good, "other-challenge")).rejects.toThrow();
    await expect(verifyRegistration(env, auth.registration({ challenge, origin: "https://evil.example" }), challenge)).rejects.toThrow();
    await expect(verifyRegistration(env, auth.registration({ challenge, rpId: "evil.example" }), challenge)).rejects.toThrow();
    await expect(verifyRegistration(env, auth.registration({ challenge, uv: false }), challenge)).rejects.toThrow();
    await expect(verifyRegistration(env, { ...good, type: "password" }, challenge)).rejects.toThrow();
    await expect(verifyRegistration(env, null as any, challenge)).rejects.toThrow();
  });

  it("verifies assertions and enforces the signature counter when non-zero", async () => {
    const auth = makeAuthenticator("cred-real-3");
    const regChallenge = "reg-challenge-3";
    const reg = await verifyRegistration(env, auth.registration({ challenge: regChallenge }), regChallenge);
    const stored = { id: reg.credentialId, publicKey: reg.publicKey, counter: 0 };

    const loginChallenge = "login-challenge-3";
    const assertion = auth.assertion({ challenge: loginChallenge, counter: 1 });
    const result = await verifyAuthentication(env, assertion, loginChallenge, stored);
    expect(result.newCounter).toBe(1);
    expect(result.userVerified).toBe(true);

    const withCounter = { ...stored, counter: 5 };
    await expect(verifyAuthentication(env, auth.assertion({ challenge: "c2", counter: 5 }), "c2", withCounter)).rejects.toThrow();
    await expect(verifyAuthentication(env, auth.assertion({ challenge: "c3", counter: 4 }), "c3", withCounter)).rejects.toThrow();
    const next = await verifyAuthentication(env, auth.assertion({ challenge: "c4", counter: 6 }), "c4", withCounter);
    expect(next.newCounter).toBe(6);

    await expect(verifyAuthentication(env, auth.assertion({ challenge: "no-uv", uv: false, counter: 7 }), "no-uv", withCounter)).rejects.toThrow();
    await expect(verifyAuthentication(env, auth.assertion({ challenge: "bad-origin", origin: "https://evil.example", counter: 8 }), "bad-origin", withCounter)).rejects.toThrow();
    await expect(verifyAuthentication(env, auth.assertion({ challenge: "bad-rp", rpId: "evil.example", counter: 9 }), "bad-rp", withCounter)).rejects.toThrow();
    await expect(verifyAuthentication(env, auth.assertion({ challenge: "wrong", counter: 10 }), "expected", withCounter)).rejects.toThrow();
  });
});
