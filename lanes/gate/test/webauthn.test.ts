import { describe, expect, it } from "vitest";
import {
  authenticationOptions, challengeFromResponse, registrationOptions,
  verifyAuthentication, verifyRegistration,
} from "../src/webauthn";
import { StoreError } from "../src/store";
import {
  makeAuthenticator, makeStore, makeVouch, registerHuman,
} from "./helpers";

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

  it("expires registration/login challenges after 5 minutes and consumes them once", async () => {
    const { store } = await makeStore();
    const now = 1_000_000;
    store.saveChallenge("ch-once", "login", now, { humanId: "h1" });
    expect(store.peekChallenge("ch-once", "login", now + 299_999)).toEqual({ humanId: "h1" });
    expect(store.peekChallenge("ch-once", "register", now + 1)).toBeNull();
    expect(store.consumeChallenge("ch-once", "login", now + 1)).toBe(true);
    expect(store.peekChallenge("ch-once", "login", now + 2)).toBeNull();
    expect(store.consumeChallenge("ch-once", "login", now + 2)).toBe(false);

    store.saveChallenge("ch-expired", "register", now, {});
    expect(store.peekChallenge("ch-expired", "register", now + 300_000)).toBeNull();
    expect(store.consumeChallenge("ch-expired", "register", now + 300_001)).toBe(false);
  });

  it("keeps credential ids unique forever, even after removal, and adds devices only for proven humans", async () => {
    const { store, founderCodeHash } = await makeStore({ disputeSeconds: 100 });
    const now = 2_000_000_000;
    const founder = registerHuman(store, {
      founder: true, codeHash: founderCodeHash, credentialId: "cred-shared", now,
    });
    store.saveChallenge("device-applicant", "device", now, { humanId: founder.humanId });
    expect(() => store.completeDevice("device-applicant", founder.humanId, "cred-extra", "pub", now))
      .toThrow(StoreError);
    expect(store.humanCredentialIds(founder.humanId)).toEqual(["cred-shared"]);

    store.admitApplicant(founder.humanId, now, false);
    store.processDue(now + 100_001);
    const t = now + 100_001;
    const v1 = await makeVouch(store, founder.humanId, t, "u1");
    expect(() => registerHuman(store, {
      codeHash: v1.codeHash, voucherId: founder.humanId, credentialId: "cred-shared", now: t,
    })).toThrow(StoreError);
    const second = registerHuman(store, {
      codeHash: v1.codeHash, voucherId: founder.humanId, credentialId: "cred-second",
      now: t, ipPrefix: "10.200.0.0/24", ipKey: "ip-second",
    });
    store.admitApplicant(second.humanId, t, false);
    const t2 = t + 100_001;
    store.processDue(t2);

    store.saveChallenge("device-proven", "device", t2, { humanId: founder.humanId });
    store.completeDevice("device-proven", founder.humanId, "cred-device-2", "pub2", t2);
    expect(store.getCredential("cred-shared")!.human_id).toBe(founder.humanId);
    expect(store.getCredential("cred-device-2")!.human_id).toBe(founder.humanId);
    store.saveChallenge("device-dup", "device", t2 + 1, { humanId: founder.humanId });
    expect(() => store.completeDevice("device-dup", founder.humanId, "cred-shared", "pub", t2 + 1))
      .toThrow(StoreError);

    const flag = store.flagHuman(founder.humanId, second.humanId, t2 + 2) as any;
    expect(flag.ok).toBe(true);
    store.resolveDispute(flag.disputeId, false, t2 + 3);
    expect(store.human(second.humanId)!.status).toBe("removed");
    const v2 = await makeVouch(store, founder.humanId, t2 + 100, "u2");
    expect(() => registerHuman(store, {
      codeHash: v2.codeHash, voucherId: founder.humanId, credentialId: "cred-second", now: t2 + 100,
    })).toThrow(StoreError);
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
