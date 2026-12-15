/**
 * 2022-11-30 — the public release of ChatGPT. Content first observed before
 * this instant is treated as "pre-synthetic" by the Vault.
 */
export const SYNTHETIC_ERA_EPOCH = Date.parse('2022-11-30T00:00:00Z');

export const PROTOCOL_VERSION = 'web4/0.4';

/** Default validity of a Human Passport credential: 180 days. */
export const PASSPORT_TTL_MS = 180 * 24 * 60 * 60 * 1000;

/** Default validity of a gateway Human Session: 12 hours. */
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

/** Minimum number of independent vouches to reach "Verified" tier. */
export const MIN_VOUCHES = 3;

export const HUMAN_SCORE_THRESHOLD = 0.72;
