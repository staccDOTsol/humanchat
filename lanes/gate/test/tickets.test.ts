import { describe, expect, it } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import {
  audienceNullifier, forkCommitment, isTicketAudience, publicJwks, sha256HexSync,
  signTicket, verifyTicket, TICKET_AUDIENCES,
} from "../src/tickets";
import { makeStore } from "./helpers";

function ticketKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const rawX = spki.subarray(spki.length - 32).toString("base64url");
  return { key: pkcs8, pubX: rawX };
}

describe("tickets, nullifiers and fork commitments", () => {
  const origin = "https://humanchat.fyi";
  const now = 1_700_000_000_000;

  it("publishes the Ed25519 public key", () => {
    const { key, pubX } = ticketKey();
    const doc = publicJwks(key);
    expect(doc.keys).toHaveLength(1);
    expect(doc.keys[0]).toMatchObject({ kty: "OKP", crv: "Ed25519", alg: "EdDSA", use: "sig", kid: "humanchat-1", x: pubX });
  });

  it("signs 60 s JWTs with unique jti and per-audience unlinkable subjects", () => {
    const { key } = ticketKey();
    const subZoo = audienceNullifier(key, "zoo", "human-1");
    expect(subZoo).toBe(sha256HexSync("humanchat-nullifier\0" + key + "\0zoo\0human-1"));
    expect(subZoo).toMatch(/^[0-9a-f]{64}$/);
    expect(audienceNullifier(key, "lping", "human-1")).not.toBe(subZoo);

    const t1 = signTicket(key, { audience: "zoo", subject: subZoo, issuer: origin, now });
    const t2 = signTicket(key, { audience: "zoo", subject: subZoo, issuer: origin, now: now + 1000 });
    const header = JSON.parse(Buffer.from(t1.ticket.split(".")[0]!, "base64url").toString());
    const payload1 = JSON.parse(Buffer.from(t1.ticket.split(".")[1]!, "base64url").toString());
    const payload2 = JSON.parse(Buffer.from(t2.ticket.split(".")[1]!, "base64url").toString());
    expect(header).toMatchObject({ alg: "EdDSA", typ: "JWT", kid: "humanchat-1" });
    expect(payload1).toMatchObject({ iss: origin, aud: "zoo", sub: subZoo });
    expect(payload1.exp - payload1.iat).toBe(60);
    expect(payload1.jti).not.toBe(payload2.jti);
    expect(t1.expiresAt).toBe((payload1.iat + 60) * 1000);
  });

  it("verifies valid tickets and fails closed on expiry, wrong key, issuer, audience or tampering", () => {
    const { key } = ticketKey();
    const other = ticketKey();
    const sub = audienceNullifier(key, "surebets", "human-2");
    const signed = signTicket(key, { audience: "surebets", subject: sub, issuer: origin, now });
    const ok = verifyTicket(key, signed.ticket, { issuer: origin, now: now + 1000 });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.audience).toBe("surebets");
      expect(ok.subject).toBe(sub);
      expect(ok.jti).toBe(signed.jti);
    }
    expect(verifyTicket(key, signed.ticket, { issuer: origin, now: signed.expiresAt }).ok).toBe(false);
    expect(verifyTicket(other.key, signed.ticket, { issuer: origin, now: now + 1000 }).ok).toBe(false);
    expect(verifyTicket(key, signed.ticket, { issuer: "https://evil.example", now: now + 1000 }).ok).toBe(false);
    expect(verifyTicket(key, signed.ticket, { issuer: origin, now: now + 1000, audiences: ["zoo"] }).ok).toBe(false);

    const [h, p, s] = signed.ticket.split(".");
    const payload = JSON.parse(Buffer.from(p!, "base64url").toString());
    const tamperedPayload = Buffer.from(JSON.stringify({ ...payload, aud: "zoo" })).toString("base64url");
    expect(verifyTicket(key, h + "." + tamperedPayload + "." + s, { issuer: origin, now: now + 1000 }).ok).toBe(false);

    const badAlg = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT", kid: "humanchat-1" })).toString("base64url");
    expect(verifyTicket(key, badAlg + "." + p + "." + s, { issuer: origin, now: now + 1000 }).ok).toBe(false);
    expect(verifyTicket(key, "not-a-jwt", { issuer: origin, now }).ok).toBe(false);
  });

  it("only allows the fixed audience list", () => {
    expect([...TICKET_AUDIENCES]).toEqual(["zoo", "lping", "surebets", "hashfun-presale"]);
    expect(isTicketAudience("zoo")).toBe(true);
    expect(isTicketAudience("other")).toBe(false);
  });

  it("burns a jti once", async () => {
    const { store } = await makeStore();
    const exp = now + 60000;
    expect(store.burnJti("jti-1", exp, now)).toBe(true);
    expect(store.burnJti("jti-1", exp, now + 1)).toBe(false);
    expect(store.burnJti("jti-2", exp, now + 2)).toBe(true);
  });

  it("computes the fork commitment from the exact domain-separated formula", () => {
    const secret = "ticket-secret-value";
    const expected = sha256HexSync("humanchat-fork\0" + secret + "\0human-9");
    expect(forkCommitment(secret, "human-9")).toBe(expected);
    expect(forkCommitment(secret, "human-9")).toMatch(/^[0-9a-f]{64}$/);
    expect(forkCommitment(secret, "human-10")).not.toBe(expected);
  });
});
