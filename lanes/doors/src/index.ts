export {
  ALLOWED_AUDIENCES,
  DEFAULT_KEYS_URL,
  DEFAULT_REDEEM_URL,
  DEFAULT_TICKET_URL,
  HUMANCHAT_ISSUER,
  HUMANCHAT_ORIGIN,
  JTI_PATTERN,
  KEY_ID_PATTERN,
  NULLIFIER_PATTERN,
  TICKET_HEADER,
  TICKET_HEADER_NAME,
  TICKET_TTL_SECONDS,
  assertAudience,
  isAudience,
  isNullifier,
  type Audience,
} from "./constants.ts";

export type { FetchLike } from "./http.ts";

export {
  KeysUnavailableError,
  KeyStore,
  MAX_CACHE_TTL_MS,
  importKeySet,
  type HumanKeySet,
  type ImportedKeySet,
  type KeyStoreOptions,
  type PublicKeyEntry,
  type PublicKeyStatus,
} from "./keys.ts";

export {
  createHumanDoor,
  isHumanDoor,
  toHumanDoor,
  type HumanDoor,
  type HumanOnlyOptions,
} from "./verifier.ts";

export {
  DEFAULT_REDEEM_TIMEOUT_MS,
  redeemTicket,
  type RedeemOutcome,
  type RedeemTicketOptions,
} from "./redeem.ts";

export {
  extractTicketHeader,
  failureHttpStatus,
  verifyLocalTicket,
  type FailureCode,
  type HeaderBag,
  type LocalVerifyOptions,
  type VerifiedHuman,
  type VerifyFailure,
  type VerifyResult,
} from "./ticket.ts";

export {
  MemoryPresaleStorage,
  PresaleCap,
  createPresaleCap,
  type CancelResult,
  type PresaleCapOptions,
  type PresaleSnapshot,
  type PresaleStatus,
  type PresaleStorage,
  type ReserveResult,
  type ReserveStorageOutcome,
} from "./presale.ts";
