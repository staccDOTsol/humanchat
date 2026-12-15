/**
 * Upper bound on how many newcomers an attacker subtree can vouch in `days`.
 *
 * Model (deliberately generous to the attacker, so the result is a true bound):
 * - Standing held by the subtree is pooled and freely allocatable (real standing is
 *   per-human and not transferable, which only makes the real system stricter).
 * - Each admission locks `stake` standing for `lockDays` days after admission, then
 *   releases it. An unused code that expires releases immediately; an attacker that
 *   wants an admission uses a code promptly, so expiry adds no capacity.
 * - At most one live (issued, unused) code per human: the attacker can use it and
 *   issue the next one sequentially, so it does not reduce the daily bound.
 * - Outside standing is the only new source of standing: either an aggregate
 *   per-day rate/cap, or per-proven-human earning capped per human.
 * - Newcomers start with 0 standing and earn only from humans outside the subtree.
 */
export interface SybilParams {
  standing?: number;
  initialStanding?: number;
  founderStanding?: number;
  stake?: number;
  vouchStake?: number;
  lockDays?: number;
  vouchLockDays?: number;
  outsideStandingPerDay?: number;
  outsideStandingCap?: number;
  earnPerProvenPerDay?: number;
  standingPerDay?: number;
  earnCapPerHuman?: number;
  standingCap?: number;
  proveDays?: number;
  disputeDays?: number;
  initialProven?: number;
}

function finiteNonNegative(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, value);
}

export function sybilBound(params: SybilParams, days: number): number {
  const initial = finiteNonNegative(params.standing ?? params.initialStanding ?? params.founderStanding, 0);
  const stake = finiteNonNegative(params.stake ?? params.vouchStake, 25);
  const lockDays = Math.max(1, Math.ceil(finiteNonNegative(params.lockDays ?? params.vouchLockDays, 14)));
  const horizon = Math.max(0, Math.floor(days));
  if (horizon === 0 || stake <= 0) return 0;

  const outsidePerDay = finiteNonNegative(params.outsideStandingPerDay, 0);
  const outsideCapRaw = params.outsideStandingCap;
  const outsideCap = typeof outsideCapRaw === "number" && Number.isFinite(outsideCapRaw)
    ? Math.max(0, outsideCapRaw) : Number.POSITIVE_INFINITY;
  const earnPerNodeDay = finiteNonNegative(params.earnPerProvenPerDay ?? params.standingPerDay, 0);
  const earnCapNode = finiteNonNegative(params.earnCapPerHuman ?? params.standingCap, 100);
  const proveDelay = Math.max(0, Math.floor(finiteNonNegative(params.proveDays ?? params.disputeDays, 1)));
  const initialProven = Math.max(0, Math.floor(finiteNonNegative(params.initialProven, 1)));

  let pool = initial;
  let total = 0;
  let outsideAdded = 0;
  const releases = new Map<number, number>();
  const cohorts: { count: number; born: number }[] = [];
  if (initialProven > 0) cohorts.push({ count: initialProven, born: -1 });

  for (let day = 0; day < horizon; day++) {
    pool += releases.get(day) ?? 0;

    if (outsidePerDay > 0) {
      const add = Math.min(outsidePerDay, Math.max(0, outsideCap - outsideAdded));
      if (add > 0) {
        pool += add;
        outsideAdded += add;
      }
    }
    if (earnPerNodeDay > 0 && earnCapNode > 0) {
      for (const c of cohorts) {
        if (c.count <= 0) continue;
        const activeDay = c.born < 0 ? 0 : c.born;
        if (day < activeDay) continue;
        const earnedBefore = earnPerNodeDay * (day - activeDay);
        const remaining = Math.max(0, earnCapNode - earnedBefore);
        const perNode = Math.min(earnPerNodeDay, remaining);
        if (perNode > 0) pool += c.count * perNode;
      }
    }

    const newcomers = Math.floor(pool / stake);
    if (newcomers > 0) {
      pool -= newcomers * stake;
      total += newcomers;
      const unlockDay = day + lockDays;
      releases.set(unlockDay, (releases.get(unlockDay) ?? 0) + newcomers * stake);
      cohorts.push({ count: newcomers, born: day + proveDelay });
    }
  }
  return total;
}
