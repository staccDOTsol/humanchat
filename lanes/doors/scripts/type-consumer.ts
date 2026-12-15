import {
  createHumanDoor,
  isAudience,
  redeemTicket,
  type HumanOnlyOptions,
  type VerifiedHuman,
  type VerifyResult,
} from "humans-only";
import { withHumanOnly } from "humans-only/worker";
import { nodeHumanOnly } from "humans-only/node";
import { expressHumanOnly } from "humans-only/express";
import { PresaleCap, createPresaleCap, type PresaleStorage } from "humans-only/presale";
import { mountEnterButton, readTicketFromFragment } from "humans-only/browser";
import {
  buildKeySet,
  deriveNullifier,
  generateSigningKey,
  importPrivateKeyBase64,
  issueTicket,
} from "humans-only/issuer";
import { createRedeemHandler, MemoryRedeemStore, type RedeemStore } from "humans-only/redeem-server";

const options: HumanOnlyOptions = { audience: "zoo" };
const door = createHumanDoor(options);
const a: Promise<VerifyResult> = door.verify("a.b.c");
const b: Promise<VerifiedHuman | null> = nodeHumanOnly(door)({} as never, {} as never);

const worker = withHumanOnly(async (_request, _env, _ctx, human) => {
  return Response.json({ sub: human.sub });
}, options);

const middleware = expressHumanOnly(options);

const browser = typeof document === "undefined" ? null : mountEnterButton("#enter", {
  audience: "hashfun-presale",
  async onTicket(ticket) {
    const data = await fetch("/api/reserve", { method: "POST", headers: { "X-Human-Ticket": ticket } });
    return data.ok ? "1 spot held" : "Try again";
  },
});
const fragment: string | null = readTicketFromFragment("#ticket=a.b.c");

const storage: PresaleStorage = {
  reserve: () => "cap_reached",
  cancel: () => false,
  has: () => false,
  count: () => 0,
};
const cap: PresaleCap = createPresaleCap({ cap: 10, storage });

async function serverSide(secret: string, privateKeyBase64: string) {
  const key = await generateSigningKey("type-consumer-key");
  const keyset = buildKeySet([key.publicKeyEntry], 30);
  const sub = await deriveNullifier({ secret, audience: "hashfun-presale", humanId: "h" });
  const privateKey = await importPrivateKeyBase64(privateKeyBase64);
  const issued = await issueTicket({ audience: "zoo", humanId: "h", secret, privateKey, kid: key.kid });
  const store: RedeemStore = new MemoryRedeemStore();
  const handler = createRedeemHandler({ keys: keyset, store });
  return { sub, ticket: issued.ticket, handler, redeem: () => redeemTicket(issued.ticket) };
}

void [a, b, worker, middleware, browser, fragment, cap, isAudience, serverSide];
