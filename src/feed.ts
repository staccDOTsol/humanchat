export interface VouchNode {
  id: string;
  voucher_id: string | null;
}

/**
 * Shortest-path distance from a starting human along vouch links, treating
 * every voucher_id edge as undirected (voucher <-> vouchee).
 * The start human has degree 0. Humans with no path are absent from the map.
 */
export function vouchDistances(startId: string, humans: VouchNode[]): Map<string, number> {
  const neighbors = new Map<string, Set<string>>();
  const ensure = (id: string): Set<string> => {
    let set = neighbors.get(id);
    if (!set) {
      set = new Set<string>();
      neighbors.set(id, set);
    }
    return set;
  };
  ensure(startId);
  for (const h of humans) {
    ensure(h.id);
    if (typeof h.voucher_id === "string" && h.voucher_id.length > 0) {
      ensure(h.id).add(h.voucher_id);
      ensure(h.voucher_id).add(h.id);
    }
  }
  const dist = new Map<string, number>();
  dist.set(startId, 0);
  const queue: string[] = [startId];
  for (let i = 0; i < queue.length; i++) {
    const current = queue[i];
    const next = dist.get(current)! + 1;
    for (const neighbor of neighbors.get(current) ?? []) {
      if (dist.has(neighbor)) continue;
      dist.set(neighbor, next);
      queue.push(neighbor);
    }
  }
  return dist;
}

/**
 * Shortest-path distance from the viewer along vouch links, treating every
 * voucher_id edge as undirected (voucher <-> vouchee).
 * The viewer has degree 0. Humans with no path are absent from the map.
 */
export function vouchDegrees(viewerId: string, humans: VouchNode[]): Map<string, number> {
  return vouchDistances(viewerId, humans);
}

export interface RankingHuman extends VouchNode {
  status: string;
}

export interface LedgerEntry {
  human_id: string;
  delta: number;
  created_at: number;
}

export interface RankWindowChange {
  diff: number;
  l1Diff: number;
  l2Diff: number;
  l3Diff: number;
  furtherDiff: number;
}

export type RankTimeframe = "1h" | "24h" | "7d" | "all";

export interface AuthorRankStats {
  vouchAgg: number;
  /** 24 hour aggregate change, kept for callers of the original API. */
  diff: number;
  l1Diff: number;
  l2Diff: number;
  l3Diff: number;
  furtherDiff: number;
  /** Weighted standing changes for every supported timeframe. */
  windows: Record<RankTimeframe, RankWindowChange>;
}

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

/** 24 hour window kept as a named export for older callers. */
export const RANK_WINDOW_MS = DAY_MS;

export const RANK_TIMEFRAMES: readonly { key: RankTimeframe; ms: number | null }[] = [
  { key: "1h", ms: HOUR_MS },
  { key: "24h", ms: DAY_MS },
  { key: "7d", ms: 7 * DAY_MS },
  { key: "all", ms: null },
];

/** Alias used by callers that describe the windows as rank windows. */
export const RANK_WINDOWS = RANK_TIMEFRAMES;

export type VouchLevel = 1 | 2 | 3 | 4;

export interface DirectedVouch {
  voucherId: string;
  voucheeId: string;
  level: VouchLevel;
}

function standingAt(ledger: LedgerEntry[], t: number): Map<string, number> {
  const standing = new Map<string, number>();
  for (const entry of ledger) {
    if (entry.created_at > t) continue;
    const delta = Number(entry.delta);
    standing.set(entry.human_id, (standing.get(entry.human_id) ?? 0) + delta);
  }
  return standing;
}

/**
 * Assign each directed vouch (vouchee.voucher_id = voucher) a level relative
 * to an author from the undirected vouch graph. Removed vouchers and removed
 * vouchees are skipped, as are vouches whose vouchee has no path to the
 * author (apart from the two author-link level-1 cases).
 */
export function authorVouches(authorId: string, humans: RankingHuman[]): DirectedVouch[] {
  const byId = new Map<string, RankingHuman>();
  for (const h of humans) byId.set(h.id, h);
  const distances = vouchDistances(authorId, humans);
  const out: DirectedVouch[] = [];

  for (const vouchee of humans) {
    if (vouchee.status === "removed") continue;
    const voucherId = vouchee.voucher_id;
    if (typeof voucherId !== "string" || voucherId.length === 0) continue;
    const voucher = byId.get(voucherId);
    if (!voucher || voucher.status === "removed") continue;

    let level: VouchLevel;
    if (vouchee.id === authorId || voucherId === authorId) {
      level = 1;
    } else {
      const distance = distances.get(vouchee.id);
      if (distance === undefined) continue;
      if (distance <= 1) level = 1;
      else if (distance === 2) level = 2;
      else if (distance === 3) level = 3;
      else level = 4;
    }
    out.push({ voucherId, voucheeId: vouchee.id, level });
  }
  return out;
}

/**
 * weightedLevel(author, L, t): sum of the voucher's standing at risk at time t
 * (the voucher's own standing at t) over directed vouches at level L.
 * Level 4 represents every level >= 4 ("further").
 */
export function weightedLevel(
  authorId: string,
  level: VouchLevel,
  humans: RankingHuman[],
  ledger: LedgerEntry[],
  t: number,
): number {
  const standings = standingAt(ledger, t);
  let sum = 0;
  for (const v of authorVouches(authorId, humans)) {
    if (v.level !== level) continue;
    sum += standings.get(v.voucherId) ?? 0;
  }
  return sum;
}

interface LevelTotals {
  l1: number;
  l2: number;
  l3: number;
  further: number;
  total: number;
}

function weightedTotals(vouches: DirectedVouch[], standing: Map<string, number>): LevelTotals {
  let l1 = 0;
  let l2 = 0;
  let l3 = 0;
  let further = 0;
  for (const v of vouches) {
    const weight = standing.get(v.voucherId) ?? 0;
    if (v.level === 1) l1 += weight;
    else if (v.level === 2) l2 += weight;
    else if (v.level === 3) l3 += weight;
    else further += weight;
  }
  return { l1, l2, l3, further, total: l1 + l2 + l3 + further };
}

function zeroWindow(): RankWindowChange {
  return { diff: 0, l1Diff: 0, l2Diff: 0, l3Diff: 0, furtherDiff: 0 };
}

function zeroWindows(): Record<RankTimeframe, RankWindowChange> {
  return { "1h": zeroWindow(), "24h": zeroWindow(), "7d": zeroWindow(), all: zeroWindow() };
}

/**
 * Server-side weighted vouch aggregate and standing-change stats across the
 * 1 hour, 24 hour, 7 day, and all-time windows.
 *
 * Standing at time t is the sum of ledger.delta for a human_id with
 * created_at <= t. Each directed vouch is weighted by the standing its
 * voucher has at risk at t (the voucher's standing at t). Removed vouchers
 * and removed vouchees are skipped. Levels come from the undirected vouch
 * graph rooted at the author: L1 is the vouch that admitted the author or a
 * vouch made by the author (and distance 1), L2 distance 2, L3 distance 3,
 * and "further" is every distance >= 4.
 *
 * For each window the aggregate change and L2/L3/further changes compare the
 * weighted totals at now with the totals at now minus the window. The all
 * time window compares against standing before any ledger rows (zero).
 */
export function authorRankStats(
  authorId: string,
  humans: RankingHuman[],
  ledger: LedgerEntry[],
  now: number,
): AuthorRankStats {
  const vouches = authorVouches(authorId, humans);
  const nowStanding = standingAt(ledger, now);
  const nowTotals = weightedTotals(vouches, nowStanding);
  const windows = zeroWindows();

  for (const frame of RANK_TIMEFRAMES) {
    const pastTotals = frame.ms === null
      ? { l1: 0, l2: 0, l3: 0, further: 0, total: 0 }
      : weightedTotals(vouches, standingAt(ledger, now - frame.ms));
    const change: RankWindowChange = {
      diff: nowTotals.total - pastTotals.total,
      l1Diff: nowTotals.l1 - pastTotals.l1,
      l2Diff: nowTotals.l2 - pastTotals.l2,
      l3Diff: nowTotals.l3 - pastTotals.l3,
      furtherDiff: nowTotals.further - pastTotals.further,
    };
    windows[frame.key] = change;
  }

  const day = windows["24h"];
  return {
    vouchAgg: nowTotals.total,
    diff: day.diff,
    l1Diff: day.l1Diff,
    l2Diff: day.l2Diff,
    l3Diff: day.l3Diff,
    furtherDiff: day.furtherDiff,
    windows,
  };
}

export const EMPTY_RANK_STATS: AuthorRankStats = {
  vouchAgg: 0,
  diff: 0,
  l1Diff: 0,
  l2Diff: 0,
  l3Diff: 0,
  furtherDiff: 0,
  windows: zeroWindows(),
};

function windowsFor(stats: AuthorRankStats): Record<RankTimeframe, RankWindowChange> {
  if (stats.windows) return stats.windows;
  // Tolerate older callers that only provided the single 24 hour fields.
  return {
    "1h": zeroWindow(),
    "24h": {
      diff: stats.diff ?? 0,
      l1Diff: stats.l1Diff ?? 0,
      l2Diff: stats.l2Diff ?? 0,
      l3Diff: stats.l3Diff ?? 0,
      furtherDiff: stats.furtherDiff ?? 0,
    },
    "7d": zeroWindow(),
    all: zeroWindow(),
  };
}

export interface RankablePost {
  id: number;
  author: string;
  created_at: number;
}

export const FEED_PRESETS = [
  "default", "newest", "closest", "standing", "any", "all", "hot", "new",
] as const;

export type FeedPreset = (typeof FEED_PRESETS)[number];

export const DEFAULT_FEED_PRESET: FeedPreset = "default";

/**
 * Only presets in the allowlist are accepted. Anything else (unknown names,
 * missing values, non-strings) falls back to the default preset.
 */
export function normalizeFeedPreset(value: unknown): FeedPreset {
  if (typeof value === "string" && (FEED_PRESETS as readonly string[]).includes(value)) {
    return value as FeedPreset;
  }
  return DEFAULT_FEED_PRESET;
}

/**
 * Closer people first by degree of separation, then newer posts first.
 * Humans with no path (degree absent) come after everyone with a path,
 * still newest first among themselves.
 */
export function rankByDegree<T extends RankablePost>(
  posts: T[],
  degrees: Map<string, number>,
): (T & { degree: number | null })[] {
  const decorated = posts.map((post) => {
    const d = degrees.get(post.author);
    return {
      post,
      sortDegree: d === undefined ? Number.POSITIVE_INFINITY : d,
      degree: d === undefined ? null : d,
    };
  });
  decorated.sort((a, b) => {
    if (a.sortDegree !== b.sortDegree) return a.sortDegree < b.sortDegree ? -1 : 1;
    if (a.post.created_at !== b.post.created_at) return b.post.created_at - a.post.created_at;
    return b.post.id - a.post.id;
  });
  return decorated.map(({ post, degree }) => ({ ...post, degree }));
}

interface DecoratedPost<T extends RankablePost> extends AuthorRankStats {
  post: T;
  sortDegree: number;
  degree: number | null;
}

/**
 * Compare weighted aggregate change and L2/L3/further weighted changes for
 * every timeframe in order: 1 hour, 24 hours, 7 days, all time.
 */
function compareWindows<T extends RankablePost>(a: DecoratedPost<T>, b: DecoratedPost<T>): number {
  for (const frame of RANK_TIMEFRAMES) {
    const wa = a.windows[frame.key];
    const wb = b.windows[frame.key];
    if (wa.diff !== wb.diff) return wb.diff - wa.diff;
    if (wa.l2Diff !== wb.l2Diff) return wb.l2Diff - wa.l2Diff;
    if (wa.l3Diff !== wb.l3Diff) return wb.l3Diff - wa.l3Diff;
    if (wa.furtherDiff !== wb.furtherDiff) return wb.furtherDiff - wa.furtherDiff;
  }
  return 0;
}

function compareNewestBreak<T extends RankablePost>(a: DecoratedPost<T>, b: DecoratedPost<T>): number {
  if (a.post.created_at !== b.post.created_at) return b.post.created_at - a.post.created_at;
  return b.post.id - a.post.id;
}

function compareDefaultOrder<T extends RankablePost>(a: DecoratedPost<T>, b: DecoratedPost<T>): number {
  if (a.sortDegree !== b.sortDegree) return a.sortDegree < b.sortDegree ? -1 : 1;
  if (a.vouchAgg !== b.vouchAgg) return b.vouchAgg - a.vouchAgg;
  const w = compareWindows(a, b);
  if (w !== 0) return w;
  return compareNewestBreak(a, b);
}

function compareHot<T extends RankablePost>(a: DecoratedPost<T>, b: DecoratedPost<T>): number {
  if (a.sortDegree !== b.sortDegree) return a.sortDegree < b.sortDegree ? -1 : 1;
  const w = compareWindows(a, b);
  if (w !== 0) return w;
  if (a.vouchAgg !== b.vouchAgg) return b.vouchAgg - a.vouchAgg;
  return compareNewestBreak(a, b);
}

function compareNew<T extends RankablePost>(a: DecoratedPost<T>, b: DecoratedPost<T>): number {
  if (a.post.created_at !== b.post.created_at) return b.post.created_at - a.post.created_at;
  const w = compareWindows(a, b);
  if (w !== 0) return w;
  return b.post.id - a.post.id;
}

function compareNewest<T extends RankablePost>(a: DecoratedPost<T>, b: DecoratedPost<T>): number {
  if (a.post.created_at !== b.post.created_at) return b.post.created_at - a.post.created_at;
  return b.post.id - a.post.id;
}

function compareClosest<T extends RankablePost>(a: DecoratedPost<T>, b: DecoratedPost<T>): number {
  if (a.sortDegree !== b.sortDegree) return a.sortDegree < b.sortDegree ? -1 : 1;
  return compareNewest(a, b);
}

function compareStanding<T extends RankablePost>(a: DecoratedPost<T>, b: DecoratedPost<T>): number {
  if (a.vouchAgg !== b.vouchAgg) return b.vouchAgg - a.vouchAgg;
  const w = compareWindows(a, b);
  if (w !== 0) return w;
  return compareNewestBreak(a, b);
}

/**
 * Full feed ranking. The preset is one of FEED_PRESETS and unknown values
 * fall back to "default".
 *
 * default: degree ascending (no path last), weighted vouchAgg descending,
 *   weighted standing changes descending for 1h, 24h, 7d, and all time
 *   (aggregate then L2, L3, further within each timeframe), created_at
 *   descending, post id descending.
 * newest: created_at descending, then post id descending.
 * closest: degree ascending (no path last), then created_at descending.
 * standing: weighted vouchAgg descending, then the multi-timeframe standing
 *   changes, then created_at descending and post id descending.
 * any: only authors with a vouch degree (any distance), default ranking.
 * all: all public posts, default ranking.
 * hot: degree ascending (no path last), weighted standing changes descending
 *   for 1h, 24h, 7d, and all time (aggregate then L2, L3, further), then
 *   weighted vouchAgg descending, then created_at descending and post id.
 * new: created_at descending, then weighted standing changes across 1h, 24h,
 *   7d, and all time, then post id descending.
 */
export function rankFeed<T extends RankablePost>(
  posts: T[],
  degrees: Map<string, number>,
  stats: Map<string, AuthorRankStats>,
  preset: string = DEFAULT_FEED_PRESET,
): (T & { degree: number | null } & AuthorRankStats)[] {
  const requested = normalizeFeedPreset(preset);
  const decorated: DecoratedPost<T>[] = [];
  for (const post of posts) {
    const d = degrees.get(post.author);
    if (requested === "any" && d === undefined) continue;
    const s = stats.get(post.author) ?? EMPTY_RANK_STATS;
    decorated.push({
      post,
      sortDegree: d === undefined ? Number.POSITIVE_INFINITY : d,
      degree: d === undefined ? null : d,
      ...s,
      windows: windowsFor(s),
    });
  }
  const compare = requested === "newest"
    ? compareNewest
    : requested === "closest"
      ? compareClosest
      : requested === "standing"
        ? compareStanding
        : requested === "hot"
          ? compareHot
          : requested === "new"
            ? compareNew
            : compareDefaultOrder;
  decorated.sort(compare);
  return decorated.map(({ post, sortDegree: _sortDegree, ...rest }) => ({ ...post, ...rest }));
}

export interface TournamentPlayer {
  id: string;
  name: string;
  standing: number;
  vouchesReceived: number;
  provenAt: number | null;
}

export interface TournamentTieBreaks {
  standing: number;
  vouchesReceived: number;
  provenAt: number | null;
  id: string;
}

export interface RankedTournamentPlayer extends TournamentPlayer {
  rank: number;
  power: number;
  tieBreaks: TournamentTieBreaks;
}

/**
 * Chess-style tournament ordering. Standing is the tournament score; ties are
 * broken by number of vouches received from proven humans, then earlier
 * proven time, then stable id.
 */
export function compareTournament(a: TournamentPlayer, b: TournamentPlayer): number {
  if (a.standing !== b.standing) return b.standing - a.standing;
  if (a.vouchesReceived !== b.vouchesReceived) return b.vouchesReceived - a.vouchesReceived;
  const ap = a.provenAt === null ? Number.POSITIVE_INFINITY : a.provenAt;
  const bp = b.provenAt === null ? Number.POSITIVE_INFINITY : b.provenAt;
  if (ap !== bp) return ap - bp;
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

function sameTournamentKey(a: TournamentPlayer, b: TournamentPlayer): boolean {
  return a.standing === b.standing &&
    a.vouchesReceived === b.vouchesReceived &&
    a.provenAt === b.provenAt &&
    a.id === b.id;
}

/**
 * Rank proven humans with competition ranks: tied entries share a rank only
 * when every tie-break (including stable id) is equal.
 */
export function rankTournament(players: TournamentPlayer[], vouchStake = 25): RankedTournamentPlayer[] {
  const stake = vouchStake > 0 ? vouchStake : 25;
  const sorted = [...players].sort(compareTournament);
  const out: RankedTournamentPlayer[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const p = sorted[i];
    const rank = i > 0 && sameTournamentKey(sorted[i - 1], p) ? out[i - 1].rank : i + 1;
    out.push({
      ...p,
      rank,
      power: Math.max(0, Math.floor(p.standing / stake)),
      tieBreaks: {
        standing: p.standing,
        vouchesReceived: p.vouchesReceived,
        provenAt: p.provenAt,
        id: p.id,
      },
    });
  }
  return out;
}
