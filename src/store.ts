import { SCHEMA, type SqlDb } from "./db";
import {
  authorRankStats, normalizeFeedPreset, rankFeed, rankTournament, vouchDegrees,
  type AuthorRankStats, type FeedPreset, type LedgerEntry, type RankedTournamentPlayer,
  type RankingHuman, type TournamentPlayer, type TournamentTieBreaks,
} from "./feed";
import { forkCommitment } from "./tickets";
import {
  applyEdit, ctEqual, makeQuestions, nextUtcMidnight, randomId, utcDay,
  type EditEvent,
} from "./typing";

const DAY_MS = 86400000;
const CODE_TTL_MS = DAY_MS;
const HOUR_MS = 3600000;

export interface StoreConfig {
  disputeSeconds: number;
  founderCodeHash: string;
  presaleCap?: number;
  founderStanding?: number;
  standingPerDay?: number;
  standingCap?: number;
  vouchStake?: number;
  vouchLockDays?: number;
  forkSecret?: string;
}

export interface Human {
  id: string;
  name: string;
  name_edited: number;
  status: string;
  prev_status: string | null;
  voucher_id: string | null;
  join_code_hash: string;
  voucher_code_hash: string | null;
  ip_prefix: string;
  admitted_at: number | null;
  proven_at: number | null;
  created_at: number;
  frozen: number;
  slashes: number;
  granted: number;
}

export interface Interview {
  id: string;
  human_id: string;
  code_hash: string;
  ip_key: string;
  ip_prefix: string;
  questions: string;
  seed: string;
  created_at: number;
  status: string;
  progress: string;
  result: string | null;
}

export interface InterviewProgress {
  stage: "asking" | "scoring" | "done";
  qIndex: number;
  questionStartedAt: number;
  draft: string;
  edits: EditEvent[];
  answers: { text: string; startedAt: number; finishedAt: number; edits: EditEvent[] }[];
  questionNonce?: string;
  lastSeq?: number;
  scoringClaim?: string;
}

function freshProgress(): InterviewProgress {
  return {
    stage: "asking",
    qIndex: 0,
    questionStartedAt: 0,
    draft: "",
    edits: [],
    answers: [],
    questionNonce: randomId(),
    lastSeq: 0,
  };
}

export interface Credential {
  id: string;
  human_id: string;
  public_key: string;
  counter: number;
  created_at: number;
}

export interface PostPart {
  mime: string;
  mimeType: string;
  content: string;
  name?: string;
}

export interface FeedEmbed {
  id: number;
  author: string;
  name: string;
  text: string;
  at: number;
  parts: PostPart[];
}

export interface FeedReply {
  id: number;
  author: string;
  name: string;
  text: string;
  at: number;
  parts: PostPart[];
  repostOf: number | null;
  quoteOf: number | null;
  repost: FeedEmbed | null;
  quote: FeedEmbed | null;
  repostCount: number;
  likes: number;
  liked: boolean;
  standing: number;
  power: number;
  rank: number | null;
  standingRank: number | null;
  tieBreaks: TournamentTieBreaks;
}

export interface FeedPost {
  id: number;
  author: string;
  name: string;
  text: string;
  at: number;
  degree: number | null;
  parts: PostPart[];
  replies: FeedReply[];
  repostOf: number | null;
  quoteOf: number | null;
  repost: FeedEmbed | null;
  quote: FeedEmbed | null;
  source?: { id: number; author: string; name: string; text: string; parts: PostPart[] } | null;
  reposts?: number;
  quotes?: number;
  repostCount: number;
  likes: number;
  likeCount: number;
  liked: boolean;
  standing: number;
  authorStanding: number;
  power: number;
  rank: number | null;
  standingRank: number | null;
  tieBreaks: TournamentTieBreaks;
}

export const ALLOWED_POST_MIMES = [
  "text/plain",
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "audio/mpeg",
  "audio/ogg",
  "application/json",
] as const;

export type PostMime = (typeof ALLOWED_POST_MIMES)[number];

const ALLOWED_MIME_SET = new Set<string>(ALLOWED_POST_MIMES);

export const MAX_PART_BYTES = 64 * 1024;
export const MAX_POST_BYTES = 16 * 1024 * 1024;
export const MAX_POST_PARTS = 1024;

const utf8 = new TextEncoder();

function splitStoredContent(content: string, maxBytes: number): string[] {
  const encoder = utf8;
  if (encoder.encode(content).length <= maxBytes) return [content];
  const chunks: string[] = [];
  let current = "";
  let bytes = 0;
  for (const ch of content) {
    const size = encoder.encode(ch).length;
    if (bytes + size > maxBytes && current) {
      chunks.push(current);
      current = "";
      bytes = 0;
    }
    current += ch;
    bytes += size;
  }
  if (current) chunks.push(current);
  return chunks;
}

function splitOversizedParts(parts: StoredPostPart[]): StoredPostPart[] {
  const out: StoredPostPart[] = [];
  let group = 1;
  for (const part of parts) {
    const chunks = splitStoredContent(part.content, MAX_PART_BYTES);
    if (chunks.length === 1) {
      out.push(part);
      continue;
    }
    const pieceGroup = group++;
    for (const chunk of chunks) {
      out.push({ ...part, content: chunk, pieceGroup });
    }
  }
  return out;
}

function reassembleParts<T extends { mime: string; content: string; name?: string | null; piece_group?: number | null }>(rows: T[]): { mime: string; content: string; name?: string }[] {
  const out: { mime: string; content: string; name?: string; pieceGroup?: number }[] = [];
  for (const row of rows) {
    const group = row.piece_group == null ? null : Number(row.piece_group);
    const prev = out.length ? out[out.length - 1] : null;
    if (group != null && prev && prev.pieceGroup === group) {
      prev.content += row.content;
      continue;
    }
    const part: { mime: string; content: string; name?: string; pieceGroup?: number } = { mime: row.mime, content: row.content };
    if (row.name) part.name = row.name;
    if (group != null) part.pieceGroup = group;
    out.push(part);
  }
  return out.map((part) => {
    const clean: { mime: string; content: string; name?: string } = { mime: part.mime, content: part.content };
    if (part.name) clean.name = part.name;
    return clean;
  });
}

function utf8Bytes(text: string): number {
  return utf8.encode(text).length;
}

interface StoredPostPart {
  mime: string;
  content: string;
  name?: string;
  pieceGroup?: number;
}

function publicPart(part: StoredPostPart): PostPart {
  const out: PostPart = { mime: part.mime, mimeType: part.mime, content: part.content };
  if (part.name) out.name = part.name;
  return out;
}

export function baseMime(mime: string): string {
  return mime.toLowerCase().split(";")[0].trim();
}

function normalizePostParts(
  rawParts: unknown,
  rawText: unknown,
): { ok: true; parts: StoredPostPart[]; text: string } | { ok: false; reason: string } {
  if (rawParts !== undefined) {
    if (!Array.isArray(rawParts)) return { ok: false, reason: "parts" };
    if (rawParts.length < 1) return { ok: false, reason: "length" };
    if (rawParts.length > MAX_POST_PARTS) return { ok: false, reason: "parts" };
    const parts: StoredPostPart[] = [];
    let total = 0;
    for (const item of rawParts) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return { ok: false, reason: "parts" };
      const raw = item as Record<string, unknown>;
      const rawMime = raw.mime ?? raw.mimeType ?? raw.type;
      if (typeof rawMime !== "string") return { ok: false, reason: "bad_mime" };
      const mime = rawMime.trim();
      if (mime.length < 1 || mime.length > 255) return { ok: false, reason: "bad_mime" };
      const content = raw.content ?? raw.data;
      if (typeof content !== "string" || content.length < 1) return { ok: false, reason: "length" };
      const rawName = raw.name ?? raw.filename ?? raw.fileName;
      const name = typeof rawName === "string" ? rawName.trim().slice(0, 255) : "";
      const bytes = utf8Bytes(content);
      total += bytes;
      if (total > MAX_POST_BYTES) return { ok: false, reason: "post_size" };
      parts.push(name ? { mime, content, name } : { mime, content });
    }
    if (parts.every((p) => baseMime(p.mime) === "text/plain" && p.content.trim().length === 0)) {
      return { ok: false, reason: "length" };
    }
    const text = parts
      .filter((p) => baseMime(p.mime) === "text/plain")
      .map((p) => p.content.trim())
      .filter((t) => t.length > 0)
      .join("\n");
    const split = splitOversizedParts(parts);
    if (split.length > MAX_POST_PARTS) return { ok: false, reason: "parts" };
    return { ok: true, parts: split, text };
  }
  if (typeof rawText !== "string") return { ok: false, reason: "length" };
  const text = rawText.trim();
  if (text.length < 1) return { ok: false, reason: "length" };
  if (utf8Bytes(text) > MAX_POST_BYTES) return { ok: false, reason: "post_size" };
  return { ok: true, parts: splitOversizedParts([{ mime: "text/plain", content: text }]), text };
}

function isPublicPartList(parts: PostPart[]): boolean {
  return parts.length > 0;
}

export class StoreError extends Error {
  code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

export interface SlashNotice {
  humanId: string;
  removed: string;
  standing: number;
  delta: number;
  slashes: number;
  frozen: boolean;
  status: string;
  reprove: boolean;
}

export class Store {
  db: SqlDb;
  cfg: Required<StoreConfig>;
  kicked = new Set<string>();
  slashNotices: SlashNotice[] = [];
  cap: number;

  constructor(db: SqlDb, cfg: StoreConfig) {
    this.db = db;
    this.cfg = {
      disputeSeconds: cfg.disputeSeconds,
      founderCodeHash: cfg.founderCodeHash,
      presaleCap: cfg.presaleCap ?? 100,
      founderStanding: cfg.founderStanding ?? 1000,
      standingPerDay: cfg.standingPerDay ?? 3,
      standingCap: cfg.standingCap ?? 100,
      vouchStake: cfg.vouchStake ?? 25,
      vouchLockDays: cfg.vouchLockDays ?? 14,
      forkSecret: cfg.forkSecret ?? "",
    };
    this.cap = this.cfg.presaleCap;

    db.execScript(SCHEMA);
    this.ensureVouchUseColumns();
    this.ensurePostEngageColumns();
    this.ensurePostPartNameColumn();
    this.ensureMessageVouchTable();
    this.ensureMessagePartsTable();
    this.ensurePieceGroupColumns();
    this.backfillVouchRedemptions();
    this.ensureRadioFirstPost();
    this.restoreTruncatedPowerReply();
    this.backfillForks();
  }

  private ensureVouchUseColumns(): void {
    const cols = this.db.all<{ name: string }>("PRAGMA table_info(vouch_codes)").map((c) => c.name);
    if (!cols.includes("max_uses")) this.db.run("ALTER TABLE vouch_codes ADD COLUMN max_uses INTEGER NOT NULL DEFAULT 1");
    if (!cols.includes("uses_count")) this.db.run("ALTER TABLE vouch_codes ADD COLUMN uses_count INTEGER NOT NULL DEFAULT 0");
    // Old single-use codes recorded only used_at. A used_at stamp means the code is spent,
    // including rows whose uses_count column was added earlier without this backfill.
    this.db.run("UPDATE vouch_codes SET uses_count = CASE WHEN max_uses > uses_count THEN max_uses ELSE uses_count END WHERE used_at IS NOT NULL AND uses_count < max_uses");
  }

  private ensurePostEngageColumns(): void {
    const cols = this.db.all<{ name: string }>("PRAGMA table_info(posts)").map((c) => c.name);
    if (!cols.includes("repost_of")) this.db.run("ALTER TABLE posts ADD COLUMN repost_of INTEGER");
    if (!cols.includes("quote_of")) this.db.run("ALTER TABLE posts ADD COLUMN quote_of INTEGER");
  }

  private ensurePieceGroupColumns(): void {
    const postCols = this.db.all<{ name: string }>("PRAGMA table_info(post_parts)").map((c) => c.name);
    if (!postCols.includes("piece_group")) this.db.run("ALTER TABLE post_parts ADD COLUMN piece_group INTEGER");
    const messageCols = this.db.all<{ name: string }>("PRAGMA table_info(message_parts)").map((c) => c.name);
    if (!messageCols.includes("piece_group")) this.db.run("ALTER TABLE message_parts ADD COLUMN piece_group INTEGER");
  }


  private restoreTruncatedPowerReply(): void {
    const truncated = "Power is how many vouches you can afford. It is your standing divided by 25, rounded down.";
    const full = [
      "Power is how many vouches you can afford. It is your standing divided by 25, rounded down.",
      "",
      "The founder starts with 1000 standing, which is 40 power. Everyone else starts with 0 standing, so 0 power. Being vouched in does not give the new person any standing.",
      "",
      "A proven person earns 3 standing per UTC day, up to 100 standing total from these daily earnings. To earn it, they have to post in a room that day, and at least 2 other admitted people from different invite branches have to have posted in that same room that day. People still on probation do not earn this.",
      "",
      "Making an invite locks 25 standing for each use, so each use costs 1 power while it is locked. Unused uses come back if the invite expires or is cancelled. A used vouch comes back to the voucher after 14 days, as long as the person they vouched for is not removed.",
      "",
      "Each like, reply, repost, or quote costs the person doing it 1 standing, if they have any. Taking a like back returns that 1. If someone you vouched for is removed, and your 25 was already returned, you lose 25. The person who vouched for you loses 10. A false flag costs the flagger 5 standing.",
      "",
      "In Advanced, power is also priced in BTC. Your standing is treated as that many QWEN, and the QWEN-BTC index converts it to BTC.",
    ].join("\n");
    this.db.run(
      "UPDATE message_vouches SET text = ? WHERE kind = 'reply' AND text = ?",
      full, truncated,
    );
  }

  private ensureMessagePartsTable(): void {
    this.db.execScript(`CREATE TABLE IF NOT EXISTS message_parts (
      message_id INTEGER NOT NULL,
      idx INTEGER NOT NULL,
      mime TEXT NOT NULL,
      content TEXT NOT NULL,
      name TEXT,
      PRIMARY KEY (message_id, idx)
    )`);
  }

  private ensureMessageVouchTable(): void {
    this.db.execScript(`CREATE TABLE IF NOT EXISTS message_vouches (
      message_id INTEGER NOT NULL,
      human_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (message_id, human_id, kind)
    )`);
  }

  private ensurePostPartNameColumn(): void {
    const cols = this.db.all<{ name: string }>("PRAGMA table_info(post_parts)").map((c) => c.name);
    if (!cols.includes("name")) this.db.run("ALTER TABLE post_parts ADD COLUMN name TEXT");
  }

  private backfillVouchRedemptions(): void {
    const rows = this.db.all<{
      id: string; voucher_id: string; voucher_code_hash: string; created_at: number;
      lock_state: string | null; status: string;
    }>(
      `SELECT h.id, h.voucher_id, h.voucher_code_hash, h.created_at, h.status, vc.lock_state
       FROM humans h
       LEFT JOIN vouch_codes vc ON vc.code_hash = h.voucher_code_hash
       LEFT JOIN vouch_redemptions r ON r.human_id = h.id
       WHERE h.voucher_id IS NOT NULL AND h.voucher_code_hash IS NOT NULL AND r.id IS NULL`,
    );
    for (const row of rows) {
      let state = "locked";
      if (row.status === "removed" || row.lock_state === "consumed") state = "consumed";
      else if (row.lock_state === "released") state = "released";
      this.db.run(
        "INSERT OR IGNORE INTO vouch_redemptions(code_hash, human_id, voucher_id, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        row.voucher_code_hash, row.id, row.voucher_id, state, row.created_at, row.created_at,
      );
    }
  }

  private mintFork(humanId: string, now: number): void {
    if (!humanId || humanId === "radio") return;
    const commitment = forkCommitment(this.cfg.forkSecret, humanId);
    this.db.run(
      "INSERT OR IGNORE INTO forks(human_id, commitment, status, created) VALUES (?, ?, 'minted', ?)",
      humanId, commitment, now,
    );
  }

  /**
   * Mint a fork row for every admitted human who lacks one, including
   * legacy rows inserted before admission started minting forks.
   */
  backfillForks(now: number = Date.now()): void {
    const rows = this.db.all<{ id: string; proven_at: number | null; admitted_at: number | null; created_at: number }>(
      `SELECT h.id, h.proven_at, h.admitted_at, h.created_at
       FROM humans h
       WHERE h.status IN ('probation', 'proven', 'disputed') AND h.id != 'radio'
         AND NOT EXISTS (SELECT 1 FROM forks f WHERE f.human_id = h.id)`,
    );
    for (const row of rows) {
      const created = row.proven_at ?? row.admitted_at ?? row.created_at ?? now;
      this.mintFork(row.id, Number(created));
    }
  }

  /** Admitted humans (probation, proven, disputed) ranked by standing with chess tie-breaks. */
  tournament(): RankedTournamentPlayer[] {
    const stake = this.cfg.vouchStake > 0 ? this.cfg.vouchStake : 25;
    const humans = this.db.all<{
      id: string; name: string; voucher_id: string | null; proven_at: number | null;
      admitted_at: number | null; created_at: number;
    }>(
      "SELECT id, name, voucher_id, proven_at, admitted_at, created_at FROM humans WHERE status IN ('probation', 'proven', 'disputed') AND id != 'radio'",
    );
    const admittedIds = new Set<string>(humans.map((h) => h.id));
    const balanceRows = this.db.all<{ human_id: string; b: number }>(
      "SELECT human_id, COALESCE(SUM(delta), 0) AS b FROM ledger GROUP BY human_id",
    );
    const balances = new Map<string, number>();
    for (const r of balanceRows) balances.set(r.human_id, Number(r.b ?? 0));
    const received = new Map<string, number>();
    const bump = (id: string, n: number) => received.set(id, (received.get(id) ?? 0) + n);
    for (const row of this.db.all<{ author: string; n: number }>(
      `SELECT m.human_id AS author, COUNT(*) AS n
       FROM message_vouches v JOIN messages m ON m.id = v.message_id
       GROUP BY m.human_id`,
    )) bump(row.author, Number(row.n ?? 0));
    for (const row of this.db.all<{ author: string; n: number }>(
      `SELECT p.human_id AS author, COUNT(*) AS n
       FROM likes l JOIN posts p ON p.id = l.post_id
       GROUP BY p.human_id`,
    )) bump(row.author, Number(row.n ?? 0));
    for (const row of this.db.all<{ author: string; n: number }>(
      `SELECT parent.human_id AS author, COUNT(*) AS n
       FROM posts child JOIN posts parent ON parent.id = child.parent_id
       GROUP BY parent.human_id`,
    )) bump(row.author, Number(row.n ?? 0));
    for (const row of this.db.all<{ author: string; n: number }>(
      `SELECT target.human_id AS author, COUNT(*) AS n
       FROM posts child JOIN posts target ON target.id = child.repost_of
       GROUP BY target.human_id`,
    )) bump(row.author, Number(row.n ?? 0));
    for (const row of this.db.all<{ author: string; n: number }>(
      `SELECT target.human_id AS author, COUNT(*) AS n
       FROM posts child JOIN posts target ON target.id = child.quote_of
       GROUP BY target.human_id`,
    )) bump(row.author, Number(row.n ?? 0));
    const players: TournamentPlayer[] = humans.map((h) => {
      const voucherAdmitted = h.voucher_id !== null && admittedIds.has(h.voucher_id);
      return {
        id: h.id,
        name: h.name,
        standing: balances.get(h.id) ?? 0,
        vouchesReceived: (voucherAdmitted ? 1 : 0) + (received.get(h.id) ?? 0),
        provenAt: h.proven_at ?? h.admitted_at ?? h.created_at ?? null,
      };
    });
    return rankTournament(players, stake);
  }

  tournamentRank(humanId: string): {
    rank: number | null;
    rating: number;
    standing: number;
    players: number;
    power: number;
    vouchesReceived: number;
    provenAt: number | null;
    tieBreaks: TournamentTieBreaks;
  } {
    const table = this.tournament();
    const standing = this.balance(humanId);
    const found = table.find((p) => p.id === humanId);
    const h = this.human(humanId);
    const tieBreaks: TournamentTieBreaks = found?.tieBreaks ?? {
      standing,
      vouchesReceived: 0,
      provenAt: h?.proven_at ?? h?.admitted_at ?? h?.created_at ?? null,
      id: humanId,
    };
    return {
      rank: found?.rank ?? null,
      rating: found?.standing ?? standing,
      standing,
      players: table.length,
      power: this.vouchPower(humanId),
      vouchesReceived: tieBreaks.vouchesReceived,
      provenAt: tieBreaks.provenAt,
      tieBreaks,
    };
  }

  /** Chess tournament rank for an admitted human, or null when not in the tournament. */
  standingRank(humanId: string): number | null {
    return this.tournament().find((p) => p.id === humanId)?.rank ?? null;
  }

  private ensureRadioFirstPost(): void {
    const stream = "https://fullstacc.fun/stream";
    const now = Date.now();
    const existing = this.db.all<{ id: string }>("SELECT id FROM humans WHERE id = ?", "radio")[0];
    if (!existing) {
      this.db.run(
        "INSERT INTO humans(id, name, status, join_code_hash, ip_prefix, created_at, admitted_at, proven_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        "radio", "FullStacc Radio", "proven", "radio", "", now, now, now,
      );
    }
    // FullStacc Radio is seeded as the first post in the feed only.
    const post = this.db.all<{ id: number }>(
      "SELECT id FROM posts WHERE human_id = ? AND text = ? AND parent_id IS NULL LIMIT 1",
      "radio", stream,
    )[0];
    if (!post) {
      this.db.run(
        "INSERT INTO posts(human_id, parent_id, text, created_at) VALUES (?, ?, ?, ?)",
        "radio", null, stream, now,
      );
      const id = Number(this.db.all<{ id: number }>("SELECT last_insert_rowid() AS id")[0]!.id);
      this.db.run(
        "INSERT INTO post_parts(post_id, idx, mime, content) VALUES (?, ?, ?, ?)",
        id, 0, "text/plain", stream,
      );
    }
  }

  drainKicked(): string[] {
    const out = [...this.kicked];
    this.kicked.clear();
    return out;
  }

  drainSlashNotices(): SlashNotice[] {
    const out = this.slashNotices;
    this.slashNotices = [];
    return out;
  }

  // ---- basics ----
  human(id: string): Human | null {
    return this.db.all<Human>("SELECT * FROM humans WHERE id = ?", id)[0] ?? null;
  }

  balance(humanId: string): number {
    return Number(this.db.all<{ b: number }>("SELECT COALESCE(SUM(delta), 0) AS b FROM ledger WHERE human_id = ?", humanId)[0]?.b ?? 0);
  }

  credit(humanId: string, delta: number, kind: string, ref: string | null, now: number): void {
    if (delta <= 0) return;
    this.db.run("INSERT INTO ledger(human_id, delta, kind, ref, created_at) VALUES (?, ?, ?, ?, ?)", humanId, delta, kind, ref, now);
  }

  debit(humanId: string, amount: number, kind: string, ref: string | null, now: number): number {
    if (amount <= 0) return 0;
    const actual = Math.min(this.balance(humanId), amount);
    if (actual <= 0) return 0;
    this.db.run("INSERT INTO ledger(human_id, delta, kind, ref, created_at) VALUES (?, ?, ?, ?, ?)", humanId, -actual, kind, ref, now);
    return actual;
  }

  // ---- vouch codes and stake ----
  unlockExpired(now: number): void {
    const stake = this.cfg.vouchStake > 0 ? this.cfg.vouchStake : 25;
    // Expire codes that still have unused uses, returning stake for unused uses only.
    const expiring = this.db.all<{ code_hash: string; voucher_id: string; max_uses: number; uses_count: number }>(
      `SELECT code_hash, voucher_id, max_uses, uses_count FROM vouch_codes
       WHERE lock_state = 'locked' AND uses_count < max_uses AND expires_at <= ?`,
      now,
    );
    for (const r of expiring) {
      const unused = Math.max(0, Number(r.max_uses ?? 1) - Number(r.uses_count ?? 0));
      this.db.tx(() => {
        const n = this.db.run("UPDATE vouch_codes SET lock_state = 'released' WHERE code_hash = ? AND lock_state = 'locked'", r.code_hash);
        if (n === 1 && unused > 0) {
          this.credit(r.voucher_id, unused * stake, "vouch_expire", r.code_hash, now);
        }
      });
    }
    // Unlock each used vouch once its admitted human has matured.
    const lockMs = this.cfg.vouchLockDays * DAY_MS;
    const matured = this.db.all<{ id: number; code_hash: string; voucher_id: string }>(
      `SELECT r.id, r.code_hash, r.voucher_id FROM vouch_redemptions r
       JOIN humans h ON h.id = r.human_id
       WHERE r.state = 'locked' AND h.admitted_at IS NOT NULL
         AND h.admitted_at + ? <= ? AND h.status != 'removed'`,
      lockMs, now,
    );
    for (const r of matured) {
      this.db.tx(() => {
        const n = this.db.run(
          "UPDATE vouch_redemptions SET state = 'released', updated_at = ? WHERE id = ? AND state = 'locked'",
          now, r.id,
        );
        if (n === 1) this.credit(r.voucher_id, stake, "vouch_unlock", r.code_hash, now);
      });
    }
    // Fully used codes with no remaining locked uses are settled.
    this.db.run(
      `UPDATE vouch_codes SET lock_state = 'released'
       WHERE lock_state = 'locked' AND uses_count >= max_uses
         AND NOT EXISTS (SELECT 1 FROM vouch_redemptions r WHERE r.code_hash = vouch_codes.code_hash AND r.state = 'locked')`,
    );
  }

  founderSlotOpen(codeHash: string): boolean {
    if (!this.cfg.founderCodeHash || !ctEqual(codeHash, this.cfg.founderCodeHash)) return false;
    const used = this.db.all<{ v: string }>("SELECT v FROM meta WHERE k = 'founder_used'")[0]?.v === "1";
    if (!used) return true;
    const usedHash = this.db.all<{ v: string }>("SELECT v FROM meta WHERE k = 'founder_used_hash'")[0]?.v ?? "";
    // A founder code that has not itself been recorded as used can open the slot once,
    // including the current code after an earlier founder account was already created.
    return usedHash !== this.cfg.founderCodeHash;
  }

  validateCodeHash(codeHash: string, now: number): { kind: "founder" } | { kind: "vouch"; voucherId: string } | null {
    if (this.founderSlotOpen(codeHash)) {
      return { kind: "founder" };
    }
    const row = this.db.all<{ voucher_id: string; lock_state: string; used_at: number | null; expires_at: number; max_uses: number; uses_count: number }>(
      "SELECT voucher_id, lock_state, used_at, expires_at, max_uses, uses_count FROM vouch_codes WHERE code_hash = ?",
      codeHash,
    )[0];
    if (!row || row.lock_state !== "locked" || row.expires_at <= now) return null;
    const maxUses = Number(row.max_uses ?? 1);
    const usesCount = Number(row.uses_count ?? 0);
    if (usesCount >= maxUses) return null;
    if (row.used_at !== null) return null;
    const voucher = this.human(row.voucher_id);
    if (!voucher || (voucher.status !== "proven" && voucher.status !== "probation") || voucher.frozen) return null;
    return { kind: "vouch", voucherId: row.voucher_id };
  }

  vouchPower(humanId: string): number {
    const stake = this.cfg.vouchStake > 0 ? this.cfg.vouchStake : 25;
    return Math.max(0, Math.floor(this.balance(humanId) / stake));
  }

  createVouch(voucherId: string, codeHash: string, now: number, uses = 1): { ok: true; expiresAt: number; uses: number } | { ok: false; error: string } {
    this.unlockExpired(now);
    const h = this.human(voucherId);
    if (!h || (h.status !== "proven" && h.status !== "probation")) return { ok: false, error: "proven_only" };
    if (h.frozen) return { ok: false, error: "frozen" };
    if (!Number.isInteger(uses) || uses < 1 || uses > 1_000_000) return { ok: false, error: "uses" };
    const stake = this.cfg.vouchStake > 0 ? this.cfg.vouchStake : 25;
    const lockAmount = stake * uses;
    if (this.balance(voucherId) < lockAmount) return { ok: false, error: "standing" };
    const maxUses = uses;
    const expiresAt = now + CODE_TTL_MS;
    this.db.tx(() => {
      this.db.run(
        "INSERT INTO vouch_codes(code_hash, voucher_id, created_at, expires_at, lock_state, max_uses, uses_count) VALUES (?, ?, ?, ?, 'locked', ?, 0)",
        codeHash, voucherId, now, expiresAt, maxUses,
      );
      this.db.run("INSERT INTO ledger(human_id, delta, kind, ref, created_at) VALUES (?, ?, 'vouch_lock', ?, ?)", voucherId, -lockAmount, codeHash, now);
    });
    return { ok: true, expiresAt, uses: maxUses };
  }

  private cancelUnusedCodes(voucherId: string, now: number): void {
    const stake = this.cfg.vouchStake > 0 ? this.cfg.vouchStake : 25;
    const rows = this.db.all<{ code_hash: string; max_uses: number; uses_count: number }>(
      `SELECT code_hash, max_uses, uses_count FROM vouch_codes
       WHERE voucher_id = ? AND lock_state = 'locked' AND uses_count < max_uses`,
      voucherId,
    );
    for (const r of rows) {
      const unused = Math.max(0, Number(r.max_uses ?? 1) - Number(r.uses_count ?? 0));
      const n = this.db.run("UPDATE vouch_codes SET lock_state = 'released' WHERE code_hash = ? AND lock_state = 'locked'", r.code_hash);
      if (n === 1 && unused > 0) this.credit(voucherId, unused * stake, "vouch_cancel", r.code_hash, now);
    }
  }

  // ---- disputes, removal, subtree rules ----
  openDispute(targetId: string, flaggerId: string | null, reason: string, now: number): string | null {
    const h = this.human(targetId);
    if (!h || (h.status !== "probation" && h.status !== "proven")) return null;
    const existing = this.db.all("SELECT id FROM disputes WHERE target_id = ? AND status = 'open'", targetId)[0];
    if (existing) return null;
    const id = randomId();
    this.db.tx(() => {
      this.db.run(
        "INSERT INTO disputes(id, target_id, flagger_id, reason, opened_at, deadline_at) VALUES (?, ?, ?, ?, ?, ?)",
        id, targetId, flaggerId, reason, now, now + this.cfg.disputeSeconds * 1000,
      );
      this.db.run("UPDATE humans SET status = 'disputed', prev_status = ? WHERE id = ?", h.status, targetId);
      this.db.run("UPDATE sessions SET fresh_until = 0 WHERE human_id = ?", targetId);
    });
    this.kicked.add(targetId);
    return id;
  }

  openDisputeFor(humanId: string): { id: string; deadline_at: number } | null {
    return this.db.all<{ id: string; deadline_at: number }>(
      "SELECT id, deadline_at FROM disputes WHERE target_id = ? AND status = 'open' ORDER BY opened_at DESC LIMIT 1",
      humanId,
    )[0] ?? null;
  }

  flagHuman(flaggerId: string, targetId: string, now: number): { ok: true; disputeId: string } | { ok: false; error: string } {
    const flagger = this.human(flaggerId);
    const target = this.human(targetId);
    if (!flagger || flagger.status !== "proven") return { ok: false, error: "proven_only" };
    if (!target) return { ok: false, error: "not_found" };
    if (target.status !== "probation" && target.status !== "proven") return { ok: false, error: "not_allowed" };
    if (target.id === flaggerId) return { ok: false, error: "self" };
    const recent = Number(this.db.all<{ c: number }>(
      "SELECT COUNT(*) AS c FROM disputes WHERE flagger_id = ? AND opened_at > ?", flaggerId, now - DAY_MS,
    )[0]?.c ?? 0);
    if (recent >= 3) return { ok: false, error: "limit" };
    const disputeId = this.openDispute(targetId, flaggerId, "flag", now);
    if (!disputeId) return { ok: false, error: "open_dispute" };
    return { ok: true, disputeId };
  }

  private subtreeIds(rootId: string): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    let frontier = [rootId];
    while (frontier.length) {
      const next: string[] = [];
      for (const id of frontier) {
        if (seen.has(id)) continue;
        seen.add(id);
        out.push(id);
        const kids = this.db.all<{ id: string }>("SELECT id FROM humans WHERE voucher_id = ?", id);
        for (const k of kids) if (!seen.has(k.id)) next.push(k.id);
      }
      frontier = next;
    }
    return out;
  }

  private freezeVoucher(voucherId: string, now: number): string[] {
    const v = this.human(voucherId);
    if (!v || v.frozen) return [];
    this.db.run("UPDATE humans SET frozen = 1 WHERE id = ?", voucherId);
    this.cancelUnusedCodes(voucherId, now);
    const opened: string[] = [];
    const newcomers = this.db.all<{ id: string }>("SELECT id FROM humans WHERE voucher_id = ? AND status = 'probation'", voucherId);
    for (const n of newcomers) {
      if (this.openDispute(n.id, null, "voucher_frozen", now)) opened.push(n.id);
    }
    return opened;
  }

  removeHuman(humanId: string, now: number): void {
    const h = this.human(humanId);
    if (!h || h.status === "removed") return;
    const before = new Map<string, number>();
    const affected = new Map<string, { reprove: boolean }>();
    const touch = (id: string): { reprove: boolean } => {
      if (!before.has(id)) before.set(id, this.balance(id));
      let entry = affected.get(id);
      if (!entry) {
        entry = { reprove: false };
        affected.set(id, entry);
      }
      return entry;
    };
    this.db.tx(() => {
      this.db.run("UPDATE humans SET status = 'removed', prev_status = NULL WHERE id = ?", humanId);
      this.db.run("DELETE FROM sessions WHERE human_id = ?", humanId);
      this.db.run("DELETE FROM chat_drafts WHERE human_id = ?", humanId);

      const fork = this.db.all<{ commitment: string; status: string }>("SELECT commitment, status FROM forks WHERE human_id = ?", humanId)[0];
      if (fork && fork.status !== "delisted") {
        this.db.run("UPDATE forks SET status = 'delisted' WHERE human_id = ?", humanId);
        this.db.run(
          "INSERT INTO outbox(kind, human_id, payload, status, created_at) VALUES ('fork_settlement', ?, ?, 'pending', ?)",
          humanId, JSON.stringify({ commitment: fork.commitment, action: "delisted" }), now,
        );
      }

      if (h.voucher_id && h.voucher_code_hash) {
        const voucher = this.human(h.voucher_id);
        const stake = this.cfg.vouchStake > 0 ? this.cfg.vouchStake : 25;
        const redemption = this.db.all<{ id: number; state: string }>(
          "SELECT id, state FROM vouch_redemptions WHERE human_id = ?", humanId,
        )[0];
        if (redemption) {
          if (redemption.state === "locked") {
            this.db.run(
              "UPDATE vouch_redemptions SET state = 'consumed', updated_at = ? WHERE id = ? AND state = 'locked'",
              now, redemption.id,
            );
          } else if (redemption.state === "released") {
            if (voucher) touch(voucher.id);
            this.debit(h.voucher_id, stake, "vouch_slash", humanId, now);
          }
        } else {
          const code = this.db.all<{ lock_state: string }>("SELECT lock_state FROM vouch_codes WHERE code_hash = ?", h.voucher_code_hash)[0];
          if (code && code.lock_state === "locked") {
            this.db.run("UPDATE vouch_codes SET lock_state = 'consumed' WHERE code_hash = ?", h.voucher_code_hash);
          } else if (code && code.lock_state === "released") {
            if (voucher) touch(voucher.id);
            this.debit(h.voucher_id, stake, "vouch_slash", humanId, now);
          }
        }
        this.db.run(
          `UPDATE vouch_codes SET lock_state = 'consumed'
           WHERE code_hash = ? AND lock_state = 'locked' AND uses_count >= max_uses
             AND NOT EXISTS (SELECT 1 FROM vouch_redemptions r WHERE r.code_hash = vouch_codes.code_hash AND r.state = 'locked')`,
          h.voucher_code_hash,
        );
        if (voucher) {
          touch(voucher.id);
          const nextSlashes = voucher.slashes + 1;
          this.db.run("UPDATE humans SET slashes = ? WHERE id = ?", nextSlashes, voucher.id);
          if (voucher.voucher_id) {
            if (this.human(voucher.voucher_id)) touch(voucher.voucher_id);
            this.debit(voucher.voucher_id, 10, "chain_slash", voucher.id, now);
          }
          if (nextSlashes >= 2) {
            const opened = this.freezeVoucher(voucher.id, now);
            for (const id of opened) touch(id).reprove = true;
          }
        }
      }
      this.cancelUnusedCodes(humanId, now);

      const descendants = this.subtreeIds(humanId).filter((id) => id !== humanId);
      for (const id of descendants) {
        const d = this.human(id);
        if (d && d.status === "probation" && this.openDispute(id, null, "subtree", now)) {
          touch(id).reprove = true;
        }
      }

      // People who previously shared a room with the removed human consumed their messages.
      const consumers = this.db.all<{ human_id: string }>(
        `SELECT DISTINCT m2.human_id AS human_id
         FROM messages m1
         JOIN messages m2 ON m2.room = m1.room
         WHERE m1.human_id = ? AND m2.human_id != ?
         UNION
         SELECT DISTINCT rr.human_id AS human_id
         FROM room_readers rr
         WHERE rr.human_id != ?
           AND rr.room IN (
             SELECT room FROM room_daily WHERE human_id = ?
             UNION
             SELECT room FROM messages WHERE human_id = ?
           )`,
        humanId, humanId, humanId, humanId, humanId,
      );
      for (const c of consumers) {
        const row = this.human(c.human_id);
        if (row && row.status !== "removed") touch(c.human_id);
      }
      // People this human vouched for trusted through that vouch.
      const vouched = this.db.all<{ id: string }>(
        `SELECT id FROM humans WHERE voucher_id = ? AND status != 'removed'
         UNION
         SELECT h.id AS id FROM vouch_redemptions r
         JOIN humans h ON h.id = r.human_id
         WHERE r.voucher_id = ? AND h.status != 'removed'
         UNION
         SELECT h.id AS id FROM vouch_codes vc
         JOIN humans h ON h.id = vc.used_by
         WHERE vc.voucher_id = ? AND h.status != 'removed'`,
        humanId, humanId, humanId,
      );
      for (const v of vouched) touch(v.id);

      let ancestorId = h.voucher_id;
      const visited = new Set<string>();
      while (ancestorId && !visited.has(ancestorId)) {
        visited.add(ancestorId);
        const anc = this.human(ancestorId);
        if (anc && anc.status !== "removed") {
          const sub = this.subtreeIds(ancestorId);
          let removals = 0;
          for (const id of sub) {
            const row = this.human(id);
            if (row && row.status === "removed") removals++;
          }
          if (removals >= 3 && !anc.frozen) {
            touch(ancestorId);
            const opened = this.freezeVoucher(ancestorId, now);
            for (const id of opened) touch(id).reprove = true;
          }
        }
        ancestorId = anc ? anc.voucher_id : null;
      }
    });
    this.kicked.add(humanId);
    for (const [id, effect] of affected) {
      if (id === humanId) continue;
      const final = this.human(id);
      if (!final) continue;
      const standing = this.balance(id);
      this.slashNotices.push({
        humanId: id,
        removed: humanId,
        standing,
        delta: standing - (before.get(id) ?? standing),
        slashes: final.slashes,
        frozen: final.frozen === 1,
        status: final.status,
        reprove: effect.reprove,
      });
    }
  }

  resolveDispute(disputeId: string, passed: boolean, now: number): { targetId: string; passed: boolean } | null {
    const d = this.db.all<{ id: string; target_id: string; flagger_id: string | null; status: string }>(
      "SELECT id, target_id, flagger_id, status FROM disputes WHERE id = ?", disputeId,
    )[0];
    if (!d || d.status !== "open") return null;
    if (passed) {
      this.db.tx(() => {
        this.db.run("UPDATE disputes SET status = 'cleared', closed_at = ? WHERE id = ?", now, disputeId);
        const h = this.human(d.target_id);
        if (h && h.status === "disputed") {
          const back = h.prev_status === "proven" ? "proven" : "probation";
          this.db.run("UPDATE humans SET status = ?, prev_status = NULL WHERE id = ?", back, h.id);
          if (back === "proven") this.mintFork(h.id, h.proven_at ?? now);
          if (d.flagger_id) this.debit(d.flagger_id, 5, "false_flag", h.id, now);
          if (back === "probation" && h.admitted_at !== null && h.admitted_at + this.cfg.disputeSeconds * 1000 <= now) {
            this.promoteOne(h.id, now);
          }
        }
      });
      return { targetId: d.target_id, passed: true };
    }
    this.db.tx(() => {
      this.db.run("UPDATE disputes SET status = 'upheld', closed_at = ? WHERE id = ?", now, disputeId);
      this.removeHuman(d.target_id, now);
    });
    return { targetId: d.target_id, passed: false };
  }

  private promoteOne(humanId: string, now: number): void {
    const h = this.human(humanId);
    if (!h || h.status !== "probation" || h.admitted_at === null) return;
    if (h.admitted_at + this.cfg.disputeSeconds * 1000 > now) return;
    const open = this.db.all("SELECT id FROM disputes WHERE target_id = ? AND status = 'open'", humanId)[0];
    if (open) return;
    this.db.tx(() => {
      this.db.run("UPDATE humans SET status = 'proven', proven_at = ?, prev_status = NULL WHERE id = ?", now, humanId);
      if (!h.granted) this.db.run("UPDATE humans SET granted = 1 WHERE id = ?", humanId);
      const commitment = forkCommitment(this.cfg.forkSecret, humanId);
      this.db.run(
        "INSERT OR IGNORE INTO forks(human_id, commitment, status, created) VALUES (?, ?, 'minted', ?)",
        humanId, commitment, now,
      );
      this.db.run("INSERT OR IGNORE INTO meat(human_id, day, created_at) VALUES (?, ?, ?)", humanId, utcDay(now), now);
    });
  }

  // ---- daily standing earn ----
  branchOf(humanId: string): string | null {
    let cur = this.human(humanId);
    if (!cur) return null;
    if (cur.voucher_id === null) return "founder";
    const seen = new Set<string>();
    while (cur.voucher_id !== null) {
      if (seen.has(cur.id)) return null;
      seen.add(cur.id);
      const parent = this.human(cur.voucher_id);
      if (!parent) return null;
      if (parent.voucher_id === null) return cur.id;
      cur = parent;
    }
    return null;
  }

  earnForDay(day: string, now: number): string[] {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return [];
    const rows = this.db.all<{ room: string; human_id: string }>(
      "SELECT room, human_id FROM room_daily WHERE day = ?",
      day,
    );
    const rooms = new Map<string, Set<string>>();
    const humanRooms = new Map<string, Set<string>>();
    for (const r of rows) {
      if (!rooms.has(r.room)) rooms.set(r.room, new Set());
      rooms.get(r.room)!.add(r.human_id);
      if (!humanRooms.has(r.human_id)) humanRooms.set(r.human_id, new Set());
      humanRooms.get(r.human_id)!.add(r.room);
    }
    const branchCache = new Map<string, string | null>();
    const branch = (id: string) => {
      if (!branchCache.has(id)) branchCache.set(id, this.branchOf(id));
      return branchCache.get(id)!;
    };
    const earned: string[] = [];
    for (const humanId of humanRooms.keys()) {
      const h = this.human(humanId);
      if (!h || h.status !== "proven") continue;
      const mine = branch(humanId);
      if (!mine) continue;
      let eligible = false;
      for (const room of humanRooms.get(humanId)!) {
        const set = rooms.get(room)!;
        const others = new Set<string>();
        for (const otherId of set) {
          if (otherId === humanId) continue;
          const other = this.human(otherId);
          if (!other || (other.status !== "probation" && other.status !== "proven")) continue;
          if (branch(otherId) !== mine) others.add(otherId);
        }
        if (others.size >= 2) { eligible = true; break; }
      }
      if (!eligible) continue;
      const already = this.db.all("SELECT id FROM ledger WHERE human_id = ? AND kind = 'daily_earn' AND ref = ?", humanId, day)[0];
      if (already) continue;
      const total = Number(this.db.all<{ s: number }>(
        "SELECT COALESCE(SUM(delta), 0) AS s FROM ledger WHERE human_id = ? AND kind = 'daily_earn'", humanId,
      )[0]?.s ?? 0);
      if (total >= this.cfg.standingCap) continue;
      const amount = Math.min(this.cfg.standingPerDay, this.cfg.standingCap - total);
      if (amount > 0) {
        this.credit(humanId, amount, "daily_earn", day, now);
        earned.push(humanId);
      }
    }
    return earned;
  }

  // ---- interviews ----
  getInterview(id: string): Interview | null {
    return this.db.all<Interview>("SELECT * FROM interviews WHERE id = ?", id)[0] ?? null;
  }

  interviewProgress(iv: Interview): InterviewProgress {
    return JSON.parse(iv.progress) as InterviewProgress;
  }

  latestInterview(humanId: string): Interview | null {
    return this.db.all<Interview>("SELECT * FROM interviews WHERE human_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", humanId)[0] ?? null;
  }

  latestActiveInterview(humanId: string): Interview | null {
    return this.db.all<Interview>("SELECT * FROM interviews WHERE human_id = ? AND status = 'active' ORDER BY created_at DESC, rowid DESC LIMIT 1", humanId)[0] ?? null;
  }

  saveProgress(id: string, p: InterviewProgress): void {
    this.db.run("UPDATE interviews SET progress = ? WHERE id = ?", JSON.stringify(p), id);
  }

  /**
   * Atomically transition an interview whose three answers are stored from
   * "asking" into "scoring" and issue a single scoring claim id. Returns null
   * if another message/connection already claimed (or the interview is not
   * active), so exactly one prover run can ever start per interview.
   */
  claimScoring(
    interviewId: string,
    proposed: InterviewProgress,
  ): { ok: true; progress: InterviewProgress; claim: string } | { ok: false; error: string } {
    return this.db.tx(() => {
      const iv = this.getInterview(interviewId);
      if (!iv || iv.status !== "active") return { ok: false as const, error: "inactive" };
      let current: InterviewProgress;
      try {
        current = this.interviewProgress(iv);
      } catch {
        return { ok: false as const, error: "progress" };
      }
      if (current.stage !== "asking" || current.qIndex !== 2) {
        return { ok: false as const, error: "not_asking" };
      }
      if (!Array.isArray(proposed.answers)) {
        return { ok: false as const, error: "answers" };
      }
      const claim = randomId();
      const captured: InterviewProgress = JSON.parse(JSON.stringify(proposed));
      captured.stage = "scoring";
      captured.scoringClaim = claim;
      this.saveProgress(interviewId, captured);
      return { ok: true as const, progress: captured, claim };
    });
  }

  failInterview(interview: Interview, reason: string, now: number): void {
    this.db.run("UPDATE interviews SET status = 'rejected', result = ? WHERE id = ?", reason, interview.id);
    if (interview.code_hash.startsWith("dispute:")) {
      const disputeId = interview.code_hash.slice("dispute:".length);
      if (reason !== "busy") this.resolveDispute(disputeId, false, now);
    }
    this.kicked.add(interview.human_id);
  }

  acceptInterview(interviewId: string, result: string): void {
    this.db.run("UPDATE interviews SET status = 'accepted', result = ? WHERE id = ?", result, interviewId);
  }

  canStartInterview(_codeHash: string, _ipKey: string, _now: number): { ok: true } | { ok: false; error: string } {
    // Many interviews have to be able to start at once, including retries after a failed check.
    // The old caps (3 per invite code, ever, and 5 per network per hour) blocked that.
    return { ok: true };
  }

  createInterview(
    humanId: string, codeHash: string, ipKey: string, ipPrefix: string, seed: string, now: number,
  ): { ok: true; interview: Interview } | { ok: false; error: string } {
    const allowed = this.canStartInterview(codeHash, ipKey, now);
    if (!allowed.ok) return allowed;
    const id = randomId();
    const progress = freshProgress();
    this.db.run(
      "INSERT INTO interviews(id, human_id, code_hash, ip_key, ip_prefix, questions, seed, created_at, status, progress) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)",
      id, humanId, codeHash, ipKey, ipPrefix, JSON.stringify(makeQuestions(seed)), seed, now, JSON.stringify(progress),
    );
    return { ok: true, interview: this.getInterview(id)! };
  }

  completeRegistration(p: {
    challenge: string; humanId: string; name: string; credentialId: string; publicKey: string;
    codeHash: string; founder: boolean; voucherId: string | null; ipKey: string; ipPrefix: string;
    tokenHash: string; seed: string; now: number;
  }): { human: Human; interview: Interview } {
    return this.db.tx(() => {
      const now = p.now;
      if (!this.consumeChallenge(p.challenge, "register", now)) throw new StoreError("challenge_used");
      if (p.founder) {
        if (!this.founderSlotOpen(p.codeHash)) throw new StoreError("founder_used");
        this.db.run("INSERT OR REPLACE INTO meta(k, v) VALUES ('founder_used', '1')");
        this.db.run("INSERT OR REPLACE INTO meta(k, v) VALUES ('founder_used_hash', ?)", p.codeHash);
      } else {
        const valid = this.validateCodeHash(p.codeHash, now);
        if (!valid || valid.kind !== "vouch") throw new StoreError("code_used");
        const n = this.db.run(
          `UPDATE vouch_codes
           SET uses_count = uses_count + 1,
               used_by = ?,
               used_at = CASE WHEN uses_count + 1 >= max_uses THEN ? ELSE used_at END
           WHERE code_hash = ? AND lock_state = 'locked' AND expires_at > ? AND uses_count < max_uses AND used_at IS NULL`,
          p.humanId, now, p.codeHash, now,
        );
        if (n !== 1) throw new StoreError("code_used");
        this.db.run(
          `INSERT INTO vouch_redemptions(code_hash, human_id, voucher_id, state, created_at, updated_at)
           VALUES (?, ?, ?, 'locked', ?, ?)`,
          p.codeHash, p.humanId, valid.voucherId, now, now,
        );
      }
      if (this.db.all("SELECT id FROM credentials WHERE id = ?", p.credentialId)[0]) throw new StoreError("cred_exists");
      const allowed = this.canStartInterview(p.codeHash, p.ipKey, now);
      if (!allowed.ok) throw new StoreError(allowed.error);
      if (this.human(p.humanId)) throw new StoreError("human_exists");

      this.db.run(
        `INSERT INTO humans(id, name, status, voucher_id, join_code_hash, voucher_code_hash, ip_prefix, created_at)
         VALUES (?, ?, 'applicant', ?, ?, ?, ?, ?)`,
        p.humanId, p.name, p.voucherId, p.codeHash, p.founder ? null : p.codeHash, p.ipPrefix, now,
      );
      this.db.run(
        "INSERT INTO credentials(id, human_id, public_key, counter, created_at) VALUES (?, ?, ?, 0, ?)",
        p.credentialId, p.humanId, p.publicKey, now,
      );
      if (p.founder) {
        this.credit(p.humanId, this.cfg.founderStanding, "founder_standing", null, now);
        this.db.run("UPDATE humans SET granted = 1 WHERE id = ?", p.humanId);
      }
      const ivId = randomId();
      const progress = freshProgress();
      this.db.run(
        "INSERT INTO interviews(id, human_id, code_hash, ip_key, ip_prefix, questions, seed, created_at, status, progress) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)",
        ivId, p.humanId, p.codeHash, p.ipKey, p.ipPrefix, JSON.stringify(makeQuestions(p.seed)), p.seed, now, JSON.stringify(progress),
      );
      this.db.run(
        "INSERT INTO sessions(token_hash, human_id, expires_at, fresh_until, created_at) VALUES (?, ?, ?, ?, ?)",
        p.tokenHash, p.humanId, now + 12 * HOUR_MS, now + 30 * 60000, now,
      );
      return { human: this.human(p.humanId)!, interview: this.getInterview(ivId)! };
    });
  }

  admitApplicant(humanId: string, now: number, scripted: boolean): Human {
    const h = this.human(humanId);
    if (!h || h.status !== "applicant") throw new StoreError("not_applicant");
    this.db.tx(() => {
      this.db.run("UPDATE humans SET status = 'probation', admitted_at = ? WHERE id = ?", now, humanId);
      this.mintFork(humanId, now);
      let auto: string | null = scripted ? "scripted" : null;
      if (h.voucher_id) {
        const prior = this.db.all<{ ip_prefix: string; admitted_at: number }>(
          "SELECT ip_prefix, admitted_at FROM humans WHERE voucher_id = ? AND id != ? AND admitted_at IS NOT NULL",
          h.voucher_id, humanId,
        );
        for (const p of prior) {
          if (p.ip_prefix === h.ip_prefix || Math.abs(p.admitted_at - now) <= 10 * 60000) {
            auto = "ring";
            break;
          }
        }
      }
      if (auto) this.openDispute(humanId, null, auto, now);
    });
    return this.human(humanId)!;
  }

  // ---- sessions / challenges ----
  saveChallenge(challenge: string, kind: string, now: number, meta: Record<string, unknown>): void {
    this.db.run("DELETE FROM challenges WHERE expires_at < ?", now - DAY_MS);
    this.db.run(
      "INSERT INTO challenges(challenge, kind, expires_at, meta) VALUES (?, ?, ?, ?)",
      challenge, kind, now + 300000, JSON.stringify(meta),
    );
  }

  peekChallenge(challenge: string, kind: string, now: number): Record<string, any> | null {
    const row = this.db.all<{ meta: string | null }>(
      "SELECT meta FROM challenges WHERE challenge = ? AND kind = ? AND used_at IS NULL AND expires_at > ?",
      challenge, kind, now,
    )[0];
    if (!row) return null;
    return row.meta ? JSON.parse(row.meta) : {};
  }

  consumeChallenge(challenge: string, kind: string, now: number): boolean {
    return this.db.run(
      "UPDATE challenges SET used_at = ? WHERE challenge = ? AND kind = ? AND used_at IS NULL AND expires_at > ?",
      now, challenge, kind, now,
    ) === 1;
  }

  getSession(tokenHash: string, now: number): { human: Human; freshUntil: number; expiresAt: number } | null {
    const s = this.db.all<{ human_id: string; expires_at: number; fresh_until: number }>(
      "SELECT human_id, expires_at, fresh_until FROM sessions WHERE token_hash = ?", tokenHash,
    )[0];
    if (!s || s.expires_at <= now) return null;
    const h = this.human(s.human_id);
    if (!h || h.status === "removed") {
      this.db.run("DELETE FROM sessions WHERE token_hash = ?", tokenHash);
      return null;
    }
    return { human: h, freshUntil: s.fresh_until, expiresAt: s.expires_at };
  }

  deleteSession(tokenHash: string): void {
    this.db.run("DELETE FROM sessions WHERE token_hash = ?", tokenHash);
  }

  createSession(humanId: string, tokenHash: string, now: number): void {
    this.db.run(
      "INSERT INTO sessions(token_hash, human_id, expires_at, fresh_until, created_at) VALUES (?, ?, ?, ?, ?)",
      tokenHash, humanId, now + 12 * HOUR_MS, now + 30 * 60000, now,
    );
  }

  completeLogin(challenge: string, tokenHash: string, humanId: string, credId: string, newCounter: number, now: number): Human {
    return this.db.tx(() => {
      if (!this.consumeChallenge(challenge, "login", now)) throw new StoreError("challenge_used");
      const h = this.human(humanId);
      if (!h || h.status === "removed") throw new StoreError("removed");
      const cred = this.getCredential(credId);
      if (!cred || cred.human_id !== humanId) throw new StoreError("cred");
      this.updateCounter(credId, humanId, newCounter);
      this.createSession(humanId, tokenHash, now);
      return h;
    });
  }

  completeReauth(challenge: string, tokenHash: string, humanId: string, credId: string, newCounter: number, now: number): Human {
    return this.db.tx(() => {
      if (!this.consumeChallenge(challenge, "reauth", now)) throw new StoreError("challenge_used");
      const h = this.human(humanId);
      if (!h || h.status === "removed") throw new StoreError("removed");
      const cred = this.getCredential(credId);
      if (!cred || cred.human_id !== humanId) throw new StoreError("cred");
      this.updateCounter(credId, humanId, newCounter);
      const n = this.db.run(
        "UPDATE sessions SET fresh_until = ? WHERE token_hash = ? AND human_id = ? AND expires_at > ?",
        now + 30 * 60000, tokenHash, humanId, now,
      );
      if (n !== 1) throw new StoreError("session");
      return h;
    });
  }

  private updateCounter(credId: string, humanId: string, newCounter: number): void {
    this.db.run(
      "UPDATE credentials SET counter = MAX(counter, ?) WHERE id = ? AND human_id = ?",
      newCounter, credId, humanId,
    );
  }

  getCredential(id: string): Credential | null {
    return this.db.all<Credential>("SELECT * FROM credentials WHERE id = ?", id)[0] ?? null;
  }

  humanCredentialIds(humanId: string): string[] {
    return this.db.all<{ id: string }>("SELECT id FROM credentials WHERE human_id = ?", humanId).map((r) => r.id);
  }

  completeDevice(challenge: string, humanId: string, credId: string, publicKey: string, now: number): void {
    this.db.tx(() => {
      if (!this.consumeChallenge(challenge, "device", now)) throw new StoreError("challenge_used");
      const h = this.human(humanId);
      if (!h || h.status !== "proven") throw new StoreError("proven_only");
      if (this.db.all("SELECT id FROM credentials WHERE id = ?", credId)[0]) throw new StoreError("cred_exists");
      this.db.run(
        "INSERT INTO credentials(id, human_id, public_key, counter, created_at) VALUES (?, ?, ?, 0, ?)",
        credId, humanId, publicKey, now,
      );
    });
  }

  // ---- due processing ----
  processDue(now: number): void {
    this.unlockExpired(now);
    const activeIvs = this.db.all<Interview>("SELECT * FROM interviews WHERE status = 'active'");
    for (const iv of activeIvs) {
      try {
        const p = this.interviewProgress(iv);
        if (p.stage === "asking" && p.questionStartedAt > 0 && p.questionStartedAt + 45000 <= now) {
          this.failInterview(iv, "timeout", now);
        }
      } catch {
        this.failInterview(iv, "timeout", now);
      }
    }
    const dueDisputes = this.db.all<{ id: string }>(
      "SELECT id FROM disputes WHERE status = 'open' AND deadline_at <= ?", now,
    );
    for (const d of dueDisputes) this.resolveDispute(d.id, false, now);
    const dueProbation = this.db.all<{ id: string }>(
      "SELECT id FROM humans WHERE status = 'probation' AND admitted_at IS NOT NULL AND admitted_at + ? <= ?",
      this.cfg.disputeSeconds * 1000, now,
    );
    for (const p of dueProbation) this.promoteOne(p.id, now);
    const proven = this.db.all<{ id: string }>("SELECT id FROM humans WHERE status = 'proven'");
    for (const h of proven) {
      this.db.run("INSERT OR IGNORE INTO meat(human_id, day, created_at) VALUES (?, ?, ?)", h.id, utcDay(now), now);
    }
    this.earnForDay(utcDay(now), now);
  }

  nextDueAt(now: number): number | null {
    const cands: number[] = [];
    const add = (v: number | null | undefined) => {
      if (typeof v === "number" && Number.isFinite(v)) cands.push(v);
    };
    const prob = this.db.all<{ t: number }>(
      "SELECT MIN(admitted_at + ?) AS t FROM humans WHERE status = 'probation' AND admitted_at IS NOT NULL",
      this.cfg.disputeSeconds * 1000,
    )[0];
    add(prob?.t);
    const d = this.db.all<{ t: number }>("SELECT MIN(deadline_at) AS t FROM disputes WHERE status = 'open'")[0];
    add(d?.t);
    const v = this.db.all<{ t: number }>(
      "SELECT MIN(expires_at) AS t FROM vouch_codes WHERE lock_state = 'locked' AND uses_count < max_uses",
    )[0];
    add(v?.t);
    const lockMs = this.cfg.vouchLockDays * DAY_MS;
    const usedLock = this.db.all<{ t: number }>(
      `SELECT MIN(h.admitted_at + ?) AS t FROM vouch_redemptions r JOIN humans h ON h.id = r.human_id
       WHERE r.state = 'locked' AND h.admitted_at IS NOT NULL AND h.status != 'removed'`,
      lockMs,
    )[0];
    add(usedLock?.t);
    const ivs = this.db.all<Interview>("SELECT * FROM interviews WHERE status = 'active'");
    for (const iv of ivs) {
      try {
        const p = this.interviewProgress(iv);
        if (p.stage === "asking" && p.questionStartedAt > 0) add(p.questionStartedAt + 45000);
      } catch {
        add(now + 1000);
      }
    }
    const anyProven = this.db.all("SELECT id FROM humans WHERE status = 'proven' LIMIT 1")[0];
    if (anyProven) add(nextUtcMidnight(now));
    if (!cands.length) return null;
    return Math.min(...cands);
  }

  // ---- chat ----
  recordRoomReader(humanId: string, room: string): void {
    this.db.run("INSERT OR IGNORE INTO room_readers(room, human_id) VALUES (?, ?)", room, humanId);
  }

  history(room: string, readerId?: string): {
    id: number; room: string; author: string; name: string; text: string; at: number;
    standing: number; power: number; rank: number | null;
    likes: number; replies: number; reposts: number; quotes: number; vouches: number;
    liked: boolean; replied: boolean; reposted: boolean; quoted: boolean;
    noVouch: boolean;
    replyItems: { author: string; name: string; text: string; at: number }[];
    quoteItems: { author: string; name: string; text: string; at: number }[];
    parts: { mime: string; mimeType: string; content: string; name?: string }[];
  }[] {
    const rows = this.db.all<{ id: number; room: string; human_id: string; name: string; text: string; created_at: number }>(
      "SELECT id, room, human_id, name, text, created_at FROM messages WHERE room = ? ORDER BY id DESC LIMIT 200", room,
    );
    if (readerId) this.recordRoomReader(readerId, room);
    const rankById = new Map(this.tournament().map((p) => [p.id, p.rank]));
    const stake = this.cfg.vouchStake > 0 ? this.cfg.vouchStake : 25;
    const balanceRows = this.db.all<{ human_id: string; b: number }>(
      "SELECT human_id, COALESCE(SUM(delta), 0) AS b FROM ledger GROUP BY human_id",
    );
    const balances = new Map<string, number>();
    for (const r of balanceRows) balances.set(r.human_id, Number(r.b ?? 0));
    const authors = this.db.all<{ id: string; voucher_id: string | null }>("SELECT id, voucher_id FROM humans");
    const voucherOf = new Map<string, string | null>();
    for (const a of authors) voucherOf.set(a.id, a.voucher_id);
    const engageRows = this.db.all<{ message_id: number; human_id: string; kind: string; text: string | null; created_at: number; name: string }>(
      `SELECT v.message_id, v.human_id, v.kind, v.text, v.created_at, h.name
       FROM message_vouches v JOIN humans h ON h.id = v.human_id
       ORDER BY v.created_at, v.message_id`,
    );
    const replyItems = new Map<number, { author: string; name: string; text: string; at: number }[]>();
    const quoteItems = new Map<number, { author: string; name: string; text: string; at: number }[]>();
    const partRows = this.db.all<{ message_id: number; mime: string; content: string; name: string | null; piece_group: number | null }>(
      "SELECT message_id, mime, content, name, piece_group FROM message_parts ORDER BY message_id, idx",
    );
    const rawByMessage = new Map<number, { mime: string; content: string; name: string | null; piece_group: number | null }[]>();
    for (const row of partRows) {
      const id = Number(row.message_id);
      const list = rawByMessage.get(id) ?? [];
      list.push(row);
      rawByMessage.set(id, list);
    }
    const partsByMessage = new Map<number, { mime: string; mimeType: string; content: string; name?: string }[]>();
    for (const [id, rows] of rawByMessage) {
      partsByMessage.set(id, reassembleParts(rows).map((part) => {
        const out: { mime: string; mimeType: string; content: string; name?: string } = { mime: part.mime, mimeType: part.mime, content: part.content };
        if (part.name) out.name = part.name;
        return out;
      }));
    }
    const engage = new Map<number, { likes: number; replies: number; reposts: number; quotes: number; liked: boolean; replied: boolean; reposted: boolean; quoted: boolean }>();
    for (const row of engageRows) {
      const id = Number(row.message_id);
      let cur = engage.get(id);
      if (!cur) {
        cur = { likes: 0, replies: 0, reposts: 0, quotes: 0, liked: false, replied: false, reposted: false, quoted: false };
        engage.set(id, cur);
      }
      const mine = !!readerId && row.human_id === readerId;
      if (row.kind === "like") { cur.likes++; if (mine) cur.liked = true; }
      else if (row.kind === "reply") { cur.replies++; if (mine) cur.replied = true; }
      else if (row.kind === "repost") { cur.reposts++; if (mine) cur.reposted = true; }
      else if (row.kind === "quote") { cur.quotes++; if (mine) cur.quoted = true; }
      if ((row.kind === "reply" || row.kind === "quote") && row.text) {
        const bucket = row.kind === "reply" ? replyItems : quoteItems;
        const list = bucket.get(id) ?? [];
        list.push({ author: row.human_id, name: row.name, text: row.text, at: row.created_at });
        bucket.set(id, list);
      }
    }
    const decorate = (m: { id: number; room: string; author: string; name: string; text: string; at: number }) => {
      const standing = balances.get(m.author) ?? 0;
      const e = engage.get(m.id) ?? { likes: 0, replies: 0, reposts: 0, quotes: 0, liked: false, replied: false, reposted: false, quoted: false };
      const vouches = e.likes + e.replies + e.reposts + e.quotes;
      const voucherId = voucherOf.get(m.author) ?? null;
      const founder = m.author !== "radio" && voucherId === null;
      const authorVouched = founder || (typeof voucherId === "string" && voucherId.length > 0);
      return {
        ...m,
        standing,
        power: Math.max(0, Math.floor(standing / stake)),
        rank: rankById.get(m.author) ?? null,
        likes: e.likes,
        replies: e.replies,
        reposts: e.reposts,
        quotes: e.quotes,
        vouches,
        liked: e.liked,
        replied: e.replied,
        reposted: e.reposted,
        quoted: e.quoted,
        noVouch: !authorVouched && vouches === 0,
        replyItems: replyItems.get(m.id) ?? [],
        quoteItems: quoteItems.get(m.id) ?? [],
        parts: partsByMessage.get(m.id) ?? [],
      };
    };
    const mapped = rows.reverse().map((r) => decorate({
      id: r.id, room: r.room, author: r.human_id, name: r.name, text: r.text, at: r.created_at,
    }));
    if (room !== "lounge") return mapped;
    const stream = "https://fullstacc.fun/stream";
    const radio = mapped.find((m) => m.author === "radio" && m.text === stream);
    const rest = mapped.filter((m) => !(m.author === "radio" && m.text === stream));
    if (radio) return [radio, ...rest];
    const stored = this.db.all<{ id: number; created_at: number }>(
      "SELECT id, created_at FROM messages WHERE room = ? AND human_id = ? AND text = ? LIMIT 1",
      "lounge", "radio", stream,
    )[0];
    if (!stored) return mapped;
    return [decorate({ id: stored.id, room: "lounge", author: "radio", name: "FullStacc Radio", text: stream, at: stored.created_at }), ...rest];
  }

  addMessage(humanId: string, room: string, text: string, now: number): {
    ok: true; message: { id: number; room: string; author: string; name: string; text: string; at: number; standing: number; power: number; rank: number | null };
  } | { ok: false; reason: string } {
    const h = this.human(humanId);
    if (!h || (h.status !== "probation" && h.status !== "proven")) return { ok: false, reason: "auth" };
    const c = Number(this.db.all<{ c: number }>(
      "SELECT COUNT(*) AS c FROM messages WHERE human_id = ? AND created_at > ?", humanId, now - 60000,
    )[0]?.c ?? 0);
    if (c >= 12) return { ok: false, reason: "rate" };
    if (text.length < 1 || utf8Bytes(text) > MAX_POST_BYTES) return { ok: false, reason: "length" };
    let id = 0;
    this.db.tx(() => {
      const day = utcDay(now);
      this.db.run("INSERT INTO messages(room, human_id, name, text, created_at) VALUES (?, ?, ?, ?, ?)", room, humanId, h.name, text, now);
      id = Number(this.db.all<{ id: number }>("SELECT last_insert_rowid() AS id")[0]!.id);
      this.db.run("INSERT OR IGNORE INTO room_daily(day, room, human_id) VALUES (?, ?, ?)", day, room, humanId);
      this.recordRoomReader(humanId, room);
      this.db.run(
        "DELETE FROM messages WHERE room = ? AND human_id != ? AND id NOT IN (SELECT id FROM messages WHERE room = ? ORDER BY id DESC LIMIT 200)",
        room, "radio", room,
      );
      this.earnForDay(day, now);
    });
    const standing = this.balance(humanId);
    const stake = this.cfg.vouchStake > 0 ? this.cfg.vouchStake : 25;
    return {
      ok: true,
      message: {
        id, room, author: humanId, name: h.name, text, at: now,
        standing,
        power: Math.max(0, Math.floor(standing / stake)),
        rank: this.tournamentRank(humanId).rank,
      },
    };
  }

  addMessageWithParts(humanId: string, room: string, text: string, parts: unknown, now: number): {
    ok: true; message: Record<string, unknown>;
  } | { ok: false; reason: string } {
    const h = this.human(humanId);
    if (!h || (h.status !== "probation" && h.status !== "proven")) return { ok: false, reason: "auth" };
    if (!/^[a-z0-9-]{1,32}$/.test(room)) return { ok: false, reason: "room" };
    const normalized = normalizePostParts(parts, text || " ");
    if (!normalized.ok) return normalized;
    const body = typeof text === "string" && text.trim() ? text : (normalized.text || normalized.parts.map((part) => part.name || part.mime).join("\n"));
    if (!body) {
      if (!normalized.parts.length) return { ok: false, reason: "length" };
    }
    const storedText = body || normalized.parts[0]?.name || "attachment";
    const c = Number(this.db.all<{ c: number }>(
      "SELECT COUNT(*) AS c FROM messages WHERE human_id = ? AND created_at > ?", humanId, now - 60000,
    )[0]?.c ?? 0);
    if (c >= 12) return { ok: false, reason: "rate" };
    let id = 0;
    this.db.tx(() => {
      const day = utcDay(now);
      this.db.run("INSERT INTO messages(room, human_id, name, text, created_at) VALUES (?, ?, ?, ?, ?)", room, humanId, h.name, storedText, now);
      id = Number(this.db.all<{ id: number }>("SELECT last_insert_rowid() AS id")[0]!.id);
      for (let i = 0; i < normalized.parts.length; i++) {
        const part = normalized.parts[i];
        this.db.run(
          "INSERT INTO message_parts(message_id, idx, mime, content, name, piece_group) VALUES (?, ?, ?, ?, ?, ?)",
          id, i, part.mime, part.content, part.name ?? null, part.pieceGroup ?? null,
        );
      }
      this.db.run("INSERT OR IGNORE INTO room_daily(day, room, human_id) VALUES (?, ?, ?)", day, room, humanId);
      this.recordRoomReader(humanId, room);
    });
    const history = this.history(room, humanId);
    const message = history.find((m) => m.id === id);
    if (!message) return { ok: false, reason: "bad_message" };
    return { ok: true, message };
  }

  messageRoom(messageId: number): string | null {
    return this.db.all<{ room: string }>("SELECT room FROM messages WHERE id = ?", messageId)[0]?.room ?? null;
  }

  messageAuthor(messageId: number): string | null {
    return this.db.all<{ human_id: string }>("SELECT human_id FROM messages WHERE id = ?", messageId)[0]?.human_id ?? null;
  }

  getChatDraft(wsId: string): { text: string; edits: EditEvent[]; room: string } {
    const row = this.db.all<{ text: string; edits: string; room: string }>("SELECT text, edits, room FROM chat_drafts WHERE ws_id = ?", wsId)[0];
    if (!row) return { text: "", edits: [], room: "lounge" };
    return { text: row.text, edits: JSON.parse(row.edits) as EditEvent[], room: row.room };
  }

  saveChatDraft(wsId: string, humanId: string, room: string, text: string, edits: EditEvent[], now: number): void {
    this.db.run(
      `INSERT INTO chat_drafts(ws_id, human_id, room, text, edits, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(ws_id) DO UPDATE SET room = excluded.room, text = excluded.text, edits = excluded.edits, updated_at = excluded.updated_at`,
      wsId, humanId, room, text, JSON.stringify(edits), now,
    );
  }

  deleteChatDraft(wsId: string): void {
    this.db.run("DELETE FROM chat_drafts WHERE ws_id = ?", wsId);
  }

  applyDraftEdit(text: string, at: number, del: number, ins: string): string | null {
    if (typeof ins !== "string" || text.length + ins.length - del > 65536) return null;
    return applyEdit(text, at, del, ins);
  }

  // ---- public feed (all signed-in humans see every post) ----
  addPost(
    humanId: string,
    rawText: unknown,
    rawParentId: unknown,
    now: number,
    rawParts?: unknown,
    rawOpts?: unknown,
    rawQuotePositional?: unknown,
  ):
    | {
      ok: true;
      post: {
        id: number; author: string; name: string; text: string; at: number;
        parentId: number | null; parts: PostPart[];
        repostOf: number | null; quoteOf: number | null;
      };
    }
    | { ok: false; reason: string } {
    const h = this.human(humanId);
    if (!h || (h.status !== "probation" && h.status !== "proven")) return { ok: false, reason: "auth" };

    let opts: { repostOf?: unknown; quoteOf?: unknown } | undefined;
    if (rawParts && !Array.isArray(rawParts) && typeof rawParts === "object" && rawOpts === undefined && rawQuotePositional === undefined &&
        ("repostOf" in (rawParts as Record<string, unknown>) || "quoteOf" in (rawParts as Record<string, unknown>) ||
         "repost_of" in (rawParts as Record<string, unknown>) || "quote_of" in (rawParts as Record<string, unknown>))) {
      opts = rawParts as { repostOf?: unknown; quoteOf?: unknown };
      rawParts = undefined;
    } else if (rawOpts && typeof rawOpts === "object" && !Array.isArray(rawOpts)) {
      opts = rawOpts as { repostOf?: unknown; quoteOf?: unknown };
    } else if (rawOpts !== undefined || rawQuotePositional !== undefined) {
      opts = { repostOf: rawOpts, quoteOf: rawQuotePositional };
    }
    const optsRecord = opts as Record<string, unknown> | undefined;
    const rawRepostOf = optsRecord?.repostOf ?? optsRecord?.repost_of;
    const rawQuoteOf = optsRecord?.quoteOf ?? optsRecord?.quote_of;
    const hasRepost = rawRepostOf !== undefined && rawRepostOf !== null;
    const hasQuote = rawQuoteOf !== undefined && rawQuoteOf !== null;
    let parentId: number | null = null;
    let repostOf: number | null = null;
    let quoteOf: number | null = null;
    let engageTargetId: number | null = null;
    let text = "";
    let parts: StoredPostPart[] = [];

    if (hasRepost) {
      if (rawParentId !== null && rawParentId !== undefined) return { ok: false, reason: "bad_repost" };
      if (hasQuote) return { ok: false, reason: "bad_repost" };
      if (typeof rawRepostOf !== "number" || !Number.isInteger(rawRepostOf) || rawRepostOf < 1) {
        return { ok: false, reason: "bad_repost" };
      }
      const target = this.db.all<{ id: number; human_id: string; repost_of: number | null; status: string }>(
        "SELECT p.id, p.human_id, p.repost_of, h.status FROM posts p JOIN humans h ON h.id = p.human_id WHERE p.id = ?",
        rawRepostOf,
      )[0];
      if (!target || target.status === "removed") return { ok: false, reason: "bad_repost" };
      const originalId = target.repost_of == null ? target.id : Number(target.repost_of);
      if (originalId !== target.id) {
        const original = this.db.all<{ id: number; status: string }>(
          "SELECT p.id, h.status FROM posts p JOIN humans h ON h.id = p.human_id WHERE p.id = ?",
          originalId,
        )[0];
        if (!original || original.status === "removed") return { ok: false, reason: "bad_repost" };
      }
      const existing = this.db.all<{
        id: number; human_id: string; name: string; text: string; created_at: number;
        parent_id: number | null; repost_of: number | null; quote_of: number | null;
      }>(
        `SELECT p.id, p.human_id, h.name, p.text, p.created_at, p.parent_id, p.repost_of, p.quote_of
         FROM posts p JOIN humans h ON h.id = p.human_id
         WHERE p.human_id = ? AND p.repost_of = ? LIMIT 1`,
        humanId, originalId,
      )[0];
      if (existing) {
        return {
          ok: true,
          post: {
            id: existing.id,
            author: existing.human_id,
            name: existing.name,
            text: existing.text,
            at: existing.created_at,
            parentId: existing.parent_id == null ? null : Number(existing.parent_id),
            parts: this.partsForPosts([{ id: existing.id, text: existing.text }]).get(existing.id) ?? [],
            repostOf: existing.repost_of == null ? null : Number(existing.repost_of),
            quoteOf: existing.quote_of == null ? null : Number(existing.quote_of),
          },
        };
      }
      repostOf = originalId;
      engageTargetId = originalId;
      text = "";
      parts = [];
      parentId = null;
    } else {
      if (hasQuote) {
        if (typeof rawQuoteOf !== "number" || !Number.isInteger(rawQuoteOf) || rawQuoteOf < 1) {
          return { ok: false, reason: "bad_quote" };
        }
        const target = this.db.all<{ id: number; status: string }>(
          "SELECT p.id, h.status FROM posts p JOIN humans h ON h.id = p.human_id WHERE p.id = ?",
          rawQuoteOf,
        )[0];
        if (!target || target.status === "removed") return { ok: false, reason: "bad_quote" };
        quoteOf = rawQuoteOf;
        engageTargetId = rawQuoteOf;
      }
      if (rawParentId !== null && rawParentId !== undefined) {
        if (typeof rawParentId !== "number" || !Number.isInteger(rawParentId)) return { ok: false, reason: "bad_parent" };
        const parent = this.db.all<{ id: number; parent_id: number | null; status: string }>(
          "SELECT p.id, p.parent_id, h.status FROM posts p JOIN humans h ON h.id = p.human_id WHERE p.id = ?",
          rawParentId,
        )[0];
        if (!parent || parent.status === "removed") return { ok: false, reason: "bad_parent" };
        if (parent.parent_id !== null) {
          const root = this.db.all<{ id: number; status: string }>(
            "SELECT p.id, h.status FROM posts p JOIN humans h ON h.id = p.human_id WHERE p.id = ?",
            parent.parent_id,
          )[0];
          if (!root || root.status === "removed") return { ok: false, reason: "bad_parent" };
          parentId = root.id;
        } else {
          parentId = parent.id;
        }
      }
      const normalized = normalizePostParts(rawParts, rawText);
      if (!normalized.ok) return normalized;
      text = normalized.text;
      parts = normalized.parts;
    }

    const recent = Number(this.db.all<{ c: number }>(
      "SELECT COUNT(*) AS c FROM posts WHERE human_id = ? AND created_at > ?",
      humanId, now - 60000,
    )[0]?.c ?? 0);
    if (recent >= 30) return { ok: false, reason: "rate" };
    let id = 0;
    this.db.tx(() => {
      this.db.run(
        "INSERT INTO posts(human_id, parent_id, text, created_at, repost_of, quote_of) VALUES (?, ?, ?, ?, ?, ?)",
        humanId, parentId, text, now, repostOf, quoteOf,
      );
      id = Number(this.db.all<{ id: number }>("SELECT last_insert_rowid() AS id")[0]!.id);
      for (let i = 0; i < parts.length; i++) {
        this.db.run(
          "INSERT INTO post_parts(post_id, idx, mime, content, name, piece_group) VALUES (?, ?, ?, ?, ?, ?)",
          id, i, parts[i].mime, parts[i].content, parts[i].name ?? null, parts[i].pieceGroup ?? null,
        );
      }
    });
    if (parentId !== null || repostOf !== null || quoteOf !== null) {
      if (this.balance(humanId) > 0) this.debit(humanId, 1, "engagement_vouch", "p:" + String(engageTargetId ?? parentId ?? repostOf ?? quoteOf) + ":post", now);
    }
    return {
      ok: true,
      post: {
        id,
        author: humanId,
        name: h.name,
        text,
        at: now,
        parentId,
        parts: parts.map(publicPart),
        repostOf,
        quoteOf,
      },
    };
  }

  private partsForPosts(posts: { id: number; text: string }[]): Map<number, PostPart[]> {
    const byPost = new Map<number, PostPart[]>();
    if (!posts.length) return byPost;
    const placeholders = posts.map(() => "?").join(",");
    const rows = this.db.all<{ post_id: number; mime: string; content: string; name: string | null; piece_group: number | null }>(
      `SELECT post_id, mime, content, name, piece_group FROM post_parts
       WHERE post_id IN (${placeholders}) ORDER BY post_id ASC, idx ASC`,
      ...posts.map((p) => p.id),
    );
    const rawByPost = new Map<number, { mime: string; content: string; name: string | null; piece_group: number | null }[]>();
    for (const row of rows) {
      const list = rawByPost.get(row.post_id) ?? [];
      list.push(row);
      rawByPost.set(row.post_id, list);
    }
    for (const [postId, grouped] of rawByPost) {
      const parts: PostPart[] = reassembleParts(grouped).map((part) => {
        const out: PostPart = { mime: part.mime, mimeType: part.mime, content: part.content };
        if (part.name) out.name = part.name;
        return out;
      });
      byPost.set(postId, parts);
    }
    for (const post of posts) {
      const existing = byPost.get(post.id);
      if (existing && isPublicPartList(existing)) continue;
      if (post.text.length > 0) {
        byPost.set(post.id, [{ mime: "text/plain", mimeType: "text/plain", content: post.text }]);
      } else {
        byPost.set(post.id, []);
      }
    }
    return byPost;
  }

  private feedSummary(id: number): FeedEmbed | null {
    const row = this.db.all<{ id: number; author: string; name: string; text: string; at: number }>(
      `SELECT p.id, p.human_id AS author, h.name, p.text, p.created_at AS at
       FROM posts p JOIN humans h ON h.id = p.human_id
       WHERE p.id = ? AND h.status != 'removed'`,
      id,
    )[0];
    if (!row) return null;
    const parts = this.partsForPosts([{ id: row.id, text: row.text }]).get(row.id) ?? [];
    return { id: row.id, author: row.author, name: row.name, text: row.text, at: Number(row.at), parts };
  }

  feed(viewerId: string, limit = 200, now = Date.now(), preset: FeedPreset = "default"): FeedPost[] {
    const requested = normalizeFeedPreset(preset);
    const humans = this.db.all<RankingHuman>("SELECT id, voucher_id, status FROM humans");
    const degrees = vouchDegrees(viewerId, humans);
    const rows = this.db.all<{ id: number; author: string; name: string; text: string; created_at: number; repost_of: number | null; quote_of: number | null }>(
      `SELECT p.id, p.human_id AS author, h.name, p.text, p.created_at, p.repost_of, p.quote_of
       FROM posts p JOIN humans h ON h.id = p.human_id
       WHERE p.parent_id IS NULL AND h.status != 'removed'`,
    );
    const ledger = this.db.all<LedgerEntry>("SELECT human_id, delta, created_at FROM ledger");
    const stats = new Map<string, AuthorRankStats>();
    for (const row of rows) {
      if (stats.has(row.author)) continue;
      stats.set(row.author, authorRankStats(row.author, humans, ledger, now));
    }
    let ranked = rankFeed(rows, degrees, stats, requested).slice(0, limit);
    const tournament = this.tournament();
    const rankById = new Map(tournament.map((p) => [p.id, p]));
    const stake = this.cfg.vouchStake > 0 ? this.cfg.vouchStake : 25;
    const authorMeta = (authorId: string) => {
      const player = rankById.get(authorId);
      const standing = this.balance(authorId);
      const h = this.human(authorId);
      const tieBreaks: TournamentTieBreaks = player?.tieBreaks ?? {
        standing,
        vouchesReceived: 0,
        provenAt: h?.proven_at ?? h?.admitted_at ?? h?.created_at ?? null,
        id: authorId,
      };
      return {
        standing,
        authorStanding: standing,
        power: Math.max(0, Math.floor(standing / stake)),
        rank: player?.rank ?? null,
        standingRank: player?.rank ?? null,
        tieBreaks,
      };
    };
    const likeCounts = new Map<number, number>();
    const likedIds = new Set<number>();
    const likeIds = new Set<number>(ranked.map((p) => p.id));
    if (likeIds.size) {
      const placeholders = Array.from(likeIds).map(() => "?").join(",");
      const countRows = this.db.all<{ post_id: number; c: number }>(
        `SELECT post_id, COUNT(*) AS c FROM likes WHERE post_id IN (${placeholders}) GROUP BY post_id`,
        ...Array.from(likeIds),
      );
      for (const row of countRows) likeCounts.set(Number(row.post_id), Number(row.c ?? 0));
      if (viewerId) {
        const likedRows = this.db.all<{ post_id: number }>(
          `SELECT post_id FROM likes WHERE human_id = ? AND post_id IN (${placeholders})`,
          viewerId, ...Array.from(likeIds),
        );
        for (const row of likedRows) likedIds.add(Number(row.post_id));
      }
    }
    const partsByPost = this.partsForPosts(ranked);
    const repliesByParent = new Map<number, FeedReply[]>();
    if (ranked.length) {
      const placeholders = ranked.map(() => "?").join(",");
      const replyRows = this.db.all<{
        id: number; parent_id: number; author: string; name: string; text: string; created_at: number;
        repost_of: number | null; quote_of: number | null;
      }>(
        `SELECT p.id, p.parent_id, p.human_id AS author, h.name, p.text, p.created_at, p.repost_of, p.quote_of
         FROM posts p JOIN humans h ON h.id = p.human_id
         WHERE p.parent_id IN (${placeholders}) AND h.status != 'removed'
         ORDER BY p.created_at ASC, p.id ASC`,
        ...ranked.map((p) => p.id),
      );
      const replyParts = this.partsForPosts(replyRows);
      for (const r of replyRows) {
        const list = repliesByParent.get(r.parent_id);
        const repostOf = r.repost_of == null ? null : Number(r.repost_of);
        const quoteOf = r.quote_of == null ? null : Number(r.quote_of);
        const repostCount = Number(this.db.all<{ c: number }>(
          "SELECT COUNT(*) AS c FROM posts WHERE repost_of = ?", r.id,
        )[0]?.c ?? 0);
        const meta = authorMeta(r.author);
        const reply: FeedReply = {
          id: r.id,
          author: r.author,
          name: r.name,
          text: r.text,
          at: r.created_at,
          parts: replyParts.get(r.id) ?? [],
          repostOf,
          quoteOf,
          repost: repostOf === null ? null : this.feedSummary(repostOf),
          quote: quoteOf === null ? null : this.feedSummary(quoteOf),
          repostCount,
          likes: this.likeCount(r.id),
          liked: this.likedBy(viewerId, r.id),
          standing: meta.standing,
          power: meta.power,
          rank: meta.rank,
          standingRank: meta.standingRank,
          tieBreaks: meta.tieBreaks,
        };
        if (list) list.push(reply);
        else repliesByParent.set(r.parent_id, [reply]);
      }
    }
    const stream = "https://fullstacc.fun/stream";
    const radioIndex = ranked.findIndex((p) => p.author === "radio" && p.text === stream);
    if (radioIndex > 0) {
      const [radioPost] = ranked.splice(radioIndex, 1);
      ranked.unshift(radioPost);
    } else if (radioIndex < 0) {
      const stored = this.db.all<{ id: number; author: string; name: string; text: string; created_at: number }>(
        `SELECT p.id, p.human_id AS author, h.name, p.text, p.created_at
         FROM posts p JOIN humans h ON h.id = p.human_id
         WHERE p.parent_id IS NULL AND p.human_id = ? AND p.text = ? LIMIT 1`,
        "radio", stream,
      )[0];
      if (stored) ranked.unshift({ ...stored, degree: 0 } as typeof ranked[number]);
    }
    if (requested === "default") {
      const voucherRows = this.db.all<{ id: string; voucher_id: string | null }>("SELECT id, voucher_id FROM humans");
      const voucherOf = new Map<string, string | null>();
      for (const row of voucherRows) voucherOf.set(row.id, row.voucher_id);
      const engaged = new Map<number, number>();
      const engageRows = this.db.all<{ id: number; n: number }>(
        `SELECT target AS id, COUNT(*) AS n FROM (
           SELECT post_id AS target FROM likes
           UNION ALL
           SELECT parent_id AS target FROM posts WHERE parent_id IS NOT NULL
           UNION ALL
           SELECT repost_of AS target FROM posts WHERE repost_of IS NOT NULL
           UNION ALL
           SELECT quote_of AS target FROM posts WHERE quote_of IS NOT NULL
         ) GROUP BY target`,
      );
      for (const row of engageRows) engaged.set(Number(row.id), Number(row.n ?? 0));
      const kept = ranked.filter((post) => {
        if (viewerId && post.author === viewerId) return true;
        const voucherId = voucherOf.get(post.author) ?? null;
        const founder = post.author !== "radio" && voucherId === null;
        if (founder || (typeof voucherId === "string" && voucherId.length > 0)) return true;
        return (engaged.get(post.id) ?? 0) > 0;
      });
      ranked = kept;
    }
    const partsByPostPinned = this.partsForPosts(ranked);
    return ranked.map((p) => {
      const repostOf = p.repost_of == null ? null : Number(p.repost_of);
      const quoteOf = p.quote_of == null ? null : Number(p.quote_of);
      const repost = repostOf === null ? null : this.feedSummary(repostOf);
      const quote = quoteOf === null ? null : this.feedSummary(quoteOf);
      const sourceRef = repost ?? quote;
      const source = sourceRef
        ? { id: sourceRef.id, author: sourceRef.author, name: sourceRef.name, text: sourceRef.text, parts: sourceRef.parts }
        : null;
      const counts = this.db.all<{ reposts: number; quotes: number }>(
        `SELECT
           COALESCE(SUM(CASE WHEN repost_of = ? THEN 1 ELSE 0 END), 0) AS reposts,
           COALESCE(SUM(CASE WHEN quote_of = ? THEN 1 ELSE 0 END), 0) AS quotes
         FROM posts WHERE repost_of = ? OR quote_of = ?`,
        p.id, p.id, p.id, p.id,
      )[0];
      const repostCount = Number(counts?.reposts ?? 0);
      const meta = authorMeta(p.author);
      const likes = likeCounts.get(p.id) ?? 0;
      return {
        id: p.id,
        author: p.author,
        name: p.name,
        text: p.text,
        at: p.created_at,
        degree: p.degree,
        parts: partsByPostPinned.get(p.id) ?? partsByPost.get(p.id) ?? [],
        replies: repliesByParent.get(p.id) ?? [],
        repostOf,
        quoteOf,
        repost,
        quote,
        source,
        reposts: repostCount,
        quotes: Number(counts?.quotes ?? 0),
        repostCount,
        likes,
        likeCount: likes,
        liked: likedIds.has(p.id),
        ...meta,
      };
    });
  }

  engagePost(
    humanId: string,
    kind: "repost" | "quote",
    targetId: number,
    rawText: unknown,
    now: number,
    rawParts?: unknown,
  ): { ok: true; post: { id: number } } | { ok: false; reason: string } {
    const h = this.human(humanId);
    if (!h || (h.status !== "probation" && h.status !== "proven")) return { ok: false, reason: "auth" };
    if (!Number.isInteger(targetId) || targetId < 1) return { ok: false, reason: "bad_parent" };
    const target = this.db.all<{ id: number; human_id: string; parent_id: number | null; status: string }>(
      "SELECT p.id, p.human_id, p.parent_id, h.status FROM posts p JOIN humans h ON h.id = p.human_id WHERE p.id = ?",
      targetId,
    )[0];
    if (!target || target.status === "removed") return { ok: false, reason: "bad_parent" };
    const rootId = target.parent_id == null ? target.id : target.parent_id;
    let text = "";
    let parts: StoredPostPart[] = [];
    if (kind === "quote") {
      const normalized = normalizePostParts(rawParts, rawText);
      if (!normalized.ok) return normalized;
      text = normalized.text;
      parts = normalized.parts;
    } else {
      const existing = this.db.all<{ id: number }>(
        "SELECT id FROM posts WHERE human_id = ? AND repost_of = ? LIMIT 1",
        humanId, rootId,
      )[0];
      if (existing) return { ok: true, post: { id: existing.id } };
      text = "";
      parts = [];
    }
    let id = 0;
    this.db.tx(() => {
      this.db.run(
        "INSERT INTO posts(human_id, parent_id, text, created_at, repost_of, quote_of) VALUES (?, NULL, ?, ?, ?, ?)",
        humanId, text, now, kind === "repost" ? rootId : null, kind === "quote" ? rootId : null,
      );
      id = Number(this.db.all<{ id: number }>("SELECT last_insert_rowid() AS id")[0]!.id);
      for (let i = 0; i < parts.length; i++) {
        this.db.run(
          "INSERT INTO post_parts(post_id, idx, mime, content, name, piece_group) VALUES (?, ?, ?, ?, ?, ?)",
          id, i, parts[i].mime, parts[i].content, parts[i].name ?? null, parts[i].pieceGroup ?? null,
        );
      }
    });
    if (this.balance(humanId) > 0) this.debit(humanId, 1, "engagement_vouch", "p:" + String(rootId) + ":" + kind, now);
    return { ok: true, post: { id } };
  }

  engageMessage(humanId: string, messageId: number, kind: string, now: number, text = ""): {
    ok: true; likes: number; replies: number; reposts: number; quotes: number; vouches: number;
    liked: boolean; replied: boolean; reposted: boolean; quoted: boolean;
  } | { ok: false; reason: string } {
    const h = this.human(humanId);
    if (!h || (h.status !== "probation" && h.status !== "proven")) return { ok: false, reason: "auth" };
    if (!Number.isInteger(messageId) || messageId < 1) return { ok: false, reason: "bad_message" };
    if (kind !== "like" && kind !== "reply" && kind !== "repost" && kind !== "quote") return { ok: false, reason: "bad_kind" };
    const msg = this.db.all<{ id: number }>("SELECT id FROM messages WHERE id = ?", messageId)[0];
    if (!msg) return { ok: false, reason: "bad_message" };
    const existing = this.db.all<{ kind: string }>(
      "SELECT kind FROM message_vouches WHERE message_id = ? AND human_id = ? AND kind = ?",
      messageId, humanId, kind,
    )[0];
    if (kind === "like" && existing) {
      this.db.run("DELETE FROM message_vouches WHERE message_id = ? AND human_id = ? AND kind = ?", messageId, humanId, kind);
      const locked = this.db.all<{ delta: number }>(
        "SELECT delta FROM ledger WHERE human_id = ? AND kind = 'engagement_vouch' AND ref = ? ORDER BY id DESC LIMIT 1",
        humanId, "m:" + String(messageId) + ":like",
      )[0];
      if (locked && locked.delta < 0) this.credit(humanId, -locked.delta, "engagement_release", "m:" + String(messageId) + ":like", now);
    } else if (!existing) {
      const body = kind === "reply" || kind === "quote" ? String(text || "") : null;
      if ((kind === "reply" || kind === "quote") && !String(text || "").trim()) return { ok: false, reason: "length" };
      this.db.run(
        "INSERT OR IGNORE INTO message_vouches(message_id, human_id, kind, text, created_at) VALUES (?, ?, ?, ?, ?)",
        messageId, humanId, kind, body, now,
      );
      if (this.balance(humanId) > 0) this.debit(humanId, 1, "engagement_vouch", "m:" + String(messageId) + ":" + kind, now);
    } else if (existing && (kind === "reply" || kind === "quote") && String(text || "").trim()) {
      this.db.run(
        "UPDATE message_vouches SET text = ?, created_at = ? WHERE message_id = ? AND human_id = ? AND kind = ?",
        String(text || ""), now, messageId, humanId, kind,
      );
    }
    const counts = { likes: 0, replies: 0, reposts: 0, quotes: 0, liked: false, replied: false, reposted: false, quoted: false };
    const rows = this.db.all<{ human_id: string; kind: string }>(
      "SELECT human_id, kind FROM message_vouches WHERE message_id = ?",
      messageId,
    );
    for (const row of rows) {
      const mine = row.human_id === humanId;
      if (row.kind === "like") { counts.likes++; if (mine) counts.liked = true; }
      else if (row.kind === "reply") { counts.replies++; if (mine) counts.replied = true; }
      else if (row.kind === "repost") { counts.reposts++; if (mine) counts.reposted = true; }
      else if (row.kind === "quote") { counts.quotes++; if (mine) counts.quoted = true; }
    }
    return { ok: true, ...counts, vouches: counts.likes + counts.replies + counts.reposts + counts.quotes };
  }

  toggleLike(humanId: string, postId: number, now: number): { ok: true; liked: boolean; likes: number } | { ok: false; reason: string } {
    const h = this.human(humanId);
    if (!h || (h.status !== "probation" && h.status !== "proven")) return { ok: false, reason: "auth" };
    if (!Number.isInteger(postId) || postId < 1) return { ok: false, reason: "bad_post" };
    const post = this.db.all<{ id: number; status: string }>(
      "SELECT p.id, h.status FROM posts p JOIN humans h ON h.id = p.human_id WHERE p.id = ?",
      postId,
    )[0];
    if (!post || post.status === "removed") return { ok: false, reason: "bad_post" };
    const existing = this.db.all("SELECT post_id FROM likes WHERE post_id = ? AND human_id = ?", postId, humanId)[0];
    let liked: boolean;
    if (existing) {
      this.db.run("DELETE FROM likes WHERE post_id = ? AND human_id = ?", postId, humanId);
      liked = false;
      const locked = this.db.all<{ delta: number }>(
        "SELECT delta FROM ledger WHERE human_id = ? AND kind = 'engagement_vouch' AND ref = ? ORDER BY id DESC LIMIT 1",
        humanId, "p:" + String(postId) + ":like",
      )[0];
      if (locked && locked.delta < 0) this.credit(humanId, -locked.delta, "engagement_release", "p:" + String(postId) + ":like", now);
    } else {
      this.db.run("INSERT OR IGNORE INTO likes(post_id, human_id, created_at) VALUES (?, ?, ?)", postId, humanId, now);
      liked = true;
      if (this.balance(humanId) > 0) this.debit(humanId, 1, "engagement_vouch", "p:" + String(postId) + ":like", now);
    }
    const likes = Number(this.db.all<{ c: number }>("SELECT COUNT(*) AS c FROM likes WHERE post_id = ?", postId)[0]?.c ?? 0);
    return { ok: true, liked, likes };
  }

  likeCount(postId: number): number {
    return Number(this.db.all<{ c: number }>("SELECT COUNT(*) AS c FROM likes WHERE post_id = ?", postId)[0]?.c ?? 0);
  }

  likedBy(humanId: string, postId: number): boolean {
    if (!humanId) return false;
    return !!this.db.all("SELECT post_id FROM likes WHERE post_id = ? AND human_id = ?", postId, humanId)[0];
  }

  // ---- pseudonym ----
  rename(humanId: string, name: string, now: number): { ok: true } | { ok: false; error: string } {
    const h = this.human(humanId);
    if (!h) return { ok: false, error: "not_found" };
    if (h.name_edited) return { ok: false, error: "once" };
    if (h.status === "removed") return { ok: false, error: "removed" };
    this.db.run("UPDATE humans SET name = ?, name_edited = 1 WHERE id = ?", name, humanId);
    return { ok: true };
  }

  // ---- presale / meat / outbox / forks ----
  presaleHeld(humanId: string): boolean {
    return this.db.all<{ held: number }>("SELECT held FROM presale WHERE human_id = ?", humanId)[0]?.held === 1;
  }

  reservePresale(humanId: string, now: number): { ok: true; held: true } | { ok: false; error: string } {
    if (this.presaleHeld(humanId)) return { ok: true, held: true };
    const count = Number(this.db.all<{ c: number }>("SELECT COUNT(*) AS c FROM presale WHERE held = 1")[0]?.c ?? 0);
    if (count >= this.cap) return { ok: false, error: "full" };
    this.db.tx(() => {
      this.db.run(
        `INSERT INTO presale(human_id, held, updated_at) VALUES (?, 1, ?)
         ON CONFLICT(human_id) DO UPDATE SET held = 1, updated_at = excluded.updated_at`,
        humanId, now,
      );
      this.db.run("INSERT INTO outbox(kind, human_id, payload, status, created_at) VALUES ('presale_hold', ?, ?, 'pending', ?)", humanId, JSON.stringify({ kind: "presale_hold" }), now);
    });
    return { ok: true, held: true };
  }

  cancelPresale(humanId: string, now: number): void {
    this.db.tx(() => {
      this.db.run("UPDATE presale SET held = 0, updated_at = ? WHERE human_id = ?", now, humanId);
      this.db.run("UPDATE outbox SET status = 'cancelled' WHERE human_id = ? AND kind = 'presale_hold' AND status = 'pending'", humanId);
    });
  }

  meatShares(humanId: string): string[] {
    return this.db.all<{ day: string }>("SELECT day FROM meat WHERE human_id = ? ORDER BY day", humanId).map((r) => r.day);
  }

  outboxRows(): { id: number; kind: string; human_id: string; status: string; payload: string }[] {
    return this.db.all("SELECT id, kind, human_id, status, payload FROM outbox ORDER BY id");
  }

  forksList(): { commitment: string; created: string; status: string }[] {
    this.backfillForks();
    return this.db.all<{ commitment: string; created: string; status: string }>(
      "SELECT commitment, date(created / 1000, 'unixepoch') AS created, status FROM forks WHERE human_id != 'radio' ORDER BY commitment ASC",
    );
  }

  forkFor(humanId: string, now: number = Date.now()): { commitment: string; status: string; created: number } | null {
    const find = (): { commitment: string; status: string; created: number } | null =>
      this.db.all<{ commitment: string; status: string; created: number }>(
        "SELECT commitment, status, created FROM forks WHERE human_id = ?", humanId,
      )[0] ?? null;
    const existing = find();
    if (existing) return existing;
    const h = this.human(humanId);
    if (h && h.id !== "radio" && (h.status === "proven" || h.status === "probation" || h.status === "disputed")) {
      const created = h.proven_at ?? h.admitted_at ?? h.created_at ?? now;
      this.mintFork(humanId, created);
      return find();
    }
    return null;
  }

  // ---- advanced self view ----
  advancedFor(humanId: string, now: number): {
    fork: { commitment: string; status: string } | null;
    humanStatus: string;
    balance: number;
    standing: number;
    power: number;
    vouchStake: number;
    rank: number | null;
    standingRank: number | null;
    rating: number;
    players: number;
    tieBreaks: TournamentTieBreaks;
    tournament: RankedTournamentPlayer[];
    vouches: { created: number; used: number; unused: number; expired: number };
    slashes: { count: number; rows: { kind: string; delta: number; created_at: number }[] };
    swaps: { available: false };
    mining: { available: true; meatShareDays: number };
    sharedBalance: { available: false };
  } {
    const h = this.human(humanId);
    this.backfillForks(now);
    const forkRow = this.forkFor(humanId, now);
    const vc = this.db.all<{ created: number; used: number; unused: number; expired: number }>(
      `SELECT COUNT(*) AS created,
         COALESCE(SUM(CASE WHEN uses_count >= max_uses THEN 1 ELSE 0 END), 0) AS used,
         COALESCE(SUM(CASE WHEN lock_state = 'locked' AND expires_at > ? AND uses_count < max_uses
                            AND used_at IS NULL THEN 1 ELSE 0 END), 0) AS unused,
         COALESCE(SUM(CASE WHEN uses_count < max_uses AND expires_at <= ? THEN 1 ELSE 0 END), 0) AS expired
       FROM vouch_codes WHERE voucher_id = ?`,
      now, now, humanId,
    )[0];
    const slashRows = this.db.all<{ kind: string; delta: number; created_at: number }>(
      "SELECT kind, delta, created_at FROM ledger WHERE human_id = ? AND kind LIKE '%slash%' ORDER BY id",
      humanId,
    ).map((r) => ({ kind: r.kind, delta: Number(r.delta), created_at: Number(r.created_at) }));
    const rankInfo = this.tournamentRank(humanId);
    return {
      fork: forkRow ? { commitment: forkRow.commitment, status: forkRow.status } : null,
      humanStatus: h?.status ?? "",
      balance: this.balance(humanId),
      standing: this.balance(humanId),
      power: this.vouchPower(humanId),
      vouchStake: this.cfg.vouchStake > 0 ? this.cfg.vouchStake : 25,
      rank: rankInfo.rank,
      standingRank: rankInfo.rank,
      rating: rankInfo.rating,
      players: rankInfo.players,
      tieBreaks: rankInfo.tieBreaks,
      tournament: this.tournament(),
      vouches: {
        created: Number(vc?.created ?? 0),
        used: Number(vc?.used ?? 0),
        unused: Number(vc?.unused ?? 0),
        expired: Number(vc?.expired ?? 0),
      },
      slashes: { count: Number(h?.slashes ?? 0), rows: slashRows },
      swaps: { available: false },
      mining: { available: true, meatShareDays: this.meatShares(humanId).length },
      sharedBalance: { available: false },
    };
  }

  // ---- tickets / ledger ----
  burnJti(jti: string, expiresAt: number, now: number): boolean {
    return this.db.tx(() => {
      this.db.run("DELETE FROM jtis WHERE expires_at < ?", now - HOUR_MS);
      if (this.db.all("SELECT jti FROM jtis WHERE jti = ?", jti)[0]) return false;
      this.db.run("INSERT INTO jtis(jti, expires_at) VALUES (?, ?)", jti, expiresAt);
      return true;
    });
  }

  ledgerRows(humanId: string): { delta: number; kind: string; ref: string | null; created_at: number }[] {
    return this.db.all("SELECT delta, kind, ref, created_at FROM ledger WHERE human_id = ? ORDER BY id", humanId);
  }
}
