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

export interface AuthorRankStats {
  vouchAgg: number;
  diff: number;
  l1Diff: number;
  l2Diff: number;
  l3Diff: number;
  furtherDiff: number;
}

export const RANK_WINDOW_MS = 24 * 60 * 60 * 1000;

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

/**
 * Server-side weighted vouch aggregate and 24 hour time-difference stats for
 * an author.
 *
 * Standing at time t is the sum of ledger.delta for a human_id with
 * created_at <= t. Each directed vouch is weighted by the standing its
 * voucher has at risk at t (the voucher's standing at t). Removed vouchers
 * and removed vouchees are skipped. Levels come from the undirected vouch
 * graph rooted at the author: L1 is the vouch that admitted the author or a
 * vouch made by the author (and distance 1), L2 distance 2, L3 distance 3,
 * and "further" is every distance >= 4.
 */
export function authorRankStats(
  authorId: string,
  humans: RankingHuman[],
  ledger: LedgerEntry[],
  now: number,
): AuthorRankStats {
  const past = now - RANK_WINDOW_MS;
  const nowStanding = standingAt(ledger, now);
  const pastStanding = standingAt(ledger, past);
  const vouches = authorVouches(authorId, humans);

  let l1Now = 0;
  let l2Now = 0;
  let l3Now = 0;
  let furtherNow = 0;
  let l1Past = 0;
  let l2Past = 0;
  let l3Past = 0;
  let furtherPast = 0;

  for (const v of vouches) {
    const n = nowStanding.get(v.voucherId) ?? 0;
    const p = pastStanding.get(v.voucherId) ?? 0;
    if (v.level === 1) { l1Now += n; l1Past += p; }
    else if (v.level === 2) { l2Now += n; l2Past += p; }
    else if (v.level === 3) { l3Now += n; l3Past += p; }
    else { furtherNow += n; furtherPast += p; }
  }

  const vouchAgg = l1Now + l2Now + l3Now + furtherNow;
  const pastAgg = l1Past + l2Past + l3Past + furtherPast;
  const l2Diff = l2Now - l2Past;
  const l3Diff = l3Now - l3Past;
  const furtherDiff = furtherNow - furtherPast;
  const l1Diff = l1Now - l1Past;
  return {
    vouchAgg,
    diff: vouchAgg - pastAgg,
    l1Diff,
    l2Diff,
    l3Diff,
    furtherDiff,
  };
}

export const EMPTY_RANK_STATS: AuthorRankStats = {
  vouchAgg: 0,
  diff: 0,
  l1Diff: 0,
  l2Diff: 0,
  l3Diff: 0,
  furtherDiff: 0,
};

export interface RankablePost {
  id: number;
  author: string;
  created_at: number;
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

/**
 * Full feed ranking:
 * 1. degree of separation from viewer ascending (no path last)
 * 2. vouchAgg descending
 * 3. aggregate diff over 24h descending
 * 4. L2 time diff descending
 * 5. L3 time diff descending
 * 6. further-level (L >= 4) time diff descending
 * 7. created_at descending, then post id descending
 */
export function rankFeed<T extends RankablePost>(
  posts: T[],
  degrees: Map<string, number>,
  stats: Map<string, AuthorRankStats>,
): (T & { degree: number | null } & AuthorRankStats)[] {
  const decorated = posts.map((post) => {
    const d = degrees.get(post.author);
    const s = stats.get(post.author) ?? EMPTY_RANK_STATS;
    return {
      post,
      sortDegree: d === undefined ? Number.POSITIVE_INFINITY : d,
      degree: d === undefined ? null : d,
      ...s,
    };
  });
  decorated.sort((a, b) => {
    if (a.sortDegree !== b.sortDegree) return a.sortDegree < b.sortDegree ? -1 : 1;
    if (a.vouchAgg !== b.vouchAgg) return b.vouchAgg - a.vouchAgg;
    if (a.diff !== b.diff) return b.diff - a.diff;
    if (a.l2Diff !== b.l2Diff) return b.l2Diff - a.l2Diff;
    if (a.l3Diff !== b.l3Diff) return b.l3Diff - a.l3Diff;
    if (a.furtherDiff !== b.furtherDiff) return b.furtherDiff - a.furtherDiff;
    if (a.post.created_at !== b.post.created_at) return b.post.created_at - a.post.created_at;
    return b.post.id - a.post.id;
  });
  return decorated.map(({ post, sortDegree: _sortDegree, ...rest }) => ({ ...post, ...rest }));
}
