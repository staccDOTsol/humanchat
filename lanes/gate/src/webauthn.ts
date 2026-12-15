import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { b64u, dec, enc, unb64u } from "./typing";

export interface WebAuthnEnv {
  RP_ID: string;
  ORIGIN: string;
}

export async function registrationOptions(
  env: WebAuthnEnv,
  userId: string,
  userName: string,
  excludeIds: string[] = [],
): Promise<Record<string, any>> {
  const opts = await generateRegistrationOptions({
    rpName: "humanchat",
    rpID: env.RP_ID,
    userName,
    userID: enc.encode(userId),
    timeout: 300000,
    attestationType: "none",
    excludeCredentials: excludeIds.map((id) => ({ id, transports: ["internal", "hybrid"] })),
    authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
    supportedAlgorithmIDs: [-7, -257],
  });
  return opts as unknown as Record<string, any>;
}

export async function authenticationOptions(
  env: WebAuthnEnv,
  allowIds?: string[],
): Promise<Record<string, any>> {
  const opts = await generateAuthenticationOptions({
    rpID: env.RP_ID,
    timeout: 300000,
    userVerification: "required",
    allowCredentials: allowIds ? allowIds.map((id) => ({ id, transports: ["internal", "hybrid"] })) : [],
  });
  return opts as unknown as Record<string, any>;
}

export function challengeFromResponse(response: RegistrationResponseJSON | AuthenticationResponseJSON): string | null {
  try {
    const raw = response?.response?.clientDataJSON;
    if (typeof raw !== "string") return null;
    const data = JSON.parse(dec.decode(unb64u(raw))) as { challenge?: unknown };
    return typeof data.challenge === "string" ? data.challenge : null;
  } catch {
    return null;
  }
}

export async function verifyRegistration(
  env: WebAuthnEnv,
  response: RegistrationResponseJSON,
  expectedChallenge: string,
): Promise<{ credentialId: string; publicKey: string; counter: number }> {
  const result = await verifyRegistrationResponse({
    response,
    expectedChallenge,
    expectedOrigin: env.ORIGIN,
    expectedRPID: env.RP_ID,
    requireUserVerification: true,
  });
  if (!result.verified || !result.registrationInfo || !result.registrationInfo.userVerified) {
    throw new Error("webauthn_registration");
  }
  const cred = result.registrationInfo.credential;
  return { credentialId: cred.id, publicKey: b64u(cred.publicKey), counter: cred.counter };
}

export async function verifyAuthentication(
  env: WebAuthnEnv,
  response: AuthenticationResponseJSON,
  expectedChallenge: string,
  stored: { id: string; publicKey: string; counter: number },
): Promise<{ newCounter: number; userVerified: boolean }> {
  const result = await verifyAuthenticationResponse({
    response,
    expectedChallenge,
    expectedOrigin: env.ORIGIN,
    expectedRPID: env.RP_ID,
    credential: { id: stored.id, publicKey: unb64u(stored.publicKey), counter: stored.counter },
    requireUserVerification: true,
  });
  if (!result.verified || !result.authenticationInfo.userVerified) {
    throw new Error("webauthn_authentication");
  }
  const counter = result.authenticationInfo.newCounter;
  if (counter > 0 && counter <= stored.counter) throw new Error("webauthn_counter");
  return { newCounter: counter, userVerified: true };
}
