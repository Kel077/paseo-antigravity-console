import {
  accountSupportsModel,
  groupForPool,
  isProbeTimedOut,
  quotaPoolForModel,
  type AccountCooldown,
  type AccountSummary,
  type FallbackStrategy,
  type ModelQuotaPool,
  type QuotaBucket,
  type QuotaGroup,
} from "../shared/contracts";
export { accountSupportsModel, groupForPool };
import { percent } from "./format";

/** True when a bucket's reported reset timestamp has already passed. */
export function isBucketResetExpired(bucket: QuotaBucket | null | undefined, now = Date.now()): boolean {
  if (!bucket || bucket.disabled || !bucket.resetTime) return false;
  const at = Date.parse(bucket.resetTime);
  return Number.isFinite(at) && at <= now;
}

/** Lengths of the quota windows agy names, matching server/usage.ts WINDOW_SECONDS. */
const QUOTA_WINDOW_MS: Readonly<Record<string, number>> = {
  "5h": 5 * 3_600_000,
  daily: 86_400_000,
  weekly: 7 * 86_400_000,
  monthly: 30 * 86_400_000,
};

/** Absorbs binary rounding when the remaining fraction lands exactly on the 2% tolerance. */
const PACE_TOLERANCE = 1e-9;

export interface QuotaPace {
  /** Fraction of the window still ahead, clamped to 0..1: the quota a uniform pace would leave. */
  timeLeft: number;
  /** remainingFraction − timeLeft; negative means usage is ahead of a uniform pace. */
  delta: number;
  /** Rounded percentage points ahead of pace; 0 while on pace. */
  aheadPercent: number;
  status: "on-pace" | "ahead";
  /** Success while on pace, warning under 20% ahead, danger from 20% ahead. */
  tone: "success" | "warning" | "danger";
}

/**
 * Compares a bucket's remaining quota with the quota a uniform pace would leave by `now`.
 * Returns null when there is nothing to draw: unknown window, missing reset or remaining value,
 * disabled bucket, or a reset time that already passed.
 */
export function quotaPace(bucket: QuotaBucket | null | undefined, now = Date.now()): QuotaPace | null {
  if (!bucket || bucket.disabled || bucket.remainingFraction === null || !bucket.resetTime) return null;
  if (isBucketResetExpired(bucket, now)) return null;
  const duration = QUOTA_WINDOW_MS[bucket["window"].trim().toLowerCase()];
  if (!duration) return null;
  const resetAt = Date.parse(bucket.resetTime);
  const timeLeft = Math.max(0, Math.min(1, (resetAt - now) / duration));
  const delta = bucket.remainingFraction - timeLeft;
  if (delta >= -0.02 - PACE_TOLERANCE) {
    return { timeLeft, delta, aheadPercent: 0, status: "on-pace", tone: "success" };
  }
  const aheadPercent = Math.round(-delta * 100);
  return {
    timeLeft,
    delta,
    aheadPercent,
    status: "ahead",
    tone: aheadPercent >= 20 ? "danger" : "warning",
  };
}

/**
 * Finds the most constrained active bucket for a named window ("5h", "weekly", "daily", "monthly"),
 * matching the server router's minimum-remaining aggregation so summaries never contradict routing.
 */
export function bucketForWindow(group: QuotaGroup | null | undefined, window: string): QuotaBucket | null {
  if (!group) return null;
  let chosen: QuotaBucket | null = null;
  for (const bucket of group.buckets) {
    if (bucket.disabled || bucket.window.trim().toLowerCase() !== window) continue;
    if (!chosen) {
      chosen = bucket;
      continue;
    }
    if (bucket.remainingFraction !== null) {
      if (chosen.remainingFraction === null || bucket.remainingFraction < chosen.remainingFraction) {
        chosen = bucket;
      }
    }
  }
  return chosen;
}

/** Minimum remaining fraction (0..1) across all active buckets of `pool`, or -1 when unknown. */
export function poolRemainingFraction(
  groups: readonly QuotaGroup[] | null | undefined,
  pool: ModelQuotaPool | null,
  now = Date.now(),
): number {
  if (!pool) return Math.max(poolRemainingFraction(groups, "gemini", now), poolRemainingFraction(groups, "third-party", now));
  const group = groupForPool(groups, pool);
  if (!group) return -1;
  let min = Infinity;
  for (const bucket of group.buckets) {
    if (bucket.disabled || bucket.remainingFraction === null) continue;
    const resetAt = bucket.resetTime ? Date.parse(bucket.resetTime) : NaN;
    const remaining = Number.isFinite(resetAt) && resetAt <= now ? 1 : bucket.remainingFraction;
    if (remaining < min) min = remaining;
  }
  return Number.isFinite(min) ? min : -1;
}

/** Earliest future reset timestamp among active buckets of `pool`, or Infinity when unknown. */
function poolSoonestReset(
  groups: readonly QuotaGroup[] | null | undefined,
  pool: ModelQuotaPool | null,
  now = Date.now(),
): number {
  if (!pool) return Math.min(poolSoonestReset(groups, "gemini", now), poolSoonestReset(groups, "third-party", now));
  const group = groupForPool(groups, pool);
  let soonest = Infinity;
  for (const bucket of group?.buckets ?? []) {
    if (bucket.disabled || !bucket.resetTime) continue;
    const at = Date.parse(bucket.resetTime);
    if (Number.isFinite(at) && at > now && at < soonest) soonest = at;
  }
  return soonest;
}

/** Compact "5H 82% / 7D 64%" readout for an account's quota pool matching `model`. */
export function compactQuotaSummary(
  account: AccountSummary,
  model: string | null | undefined,
  locale: string,
): string | null {
  if (account.status !== "signed-in" || !account.quota?.length) return null;
  const pool = quotaPoolForModel(model);
  const group = groupForPool(account.quota, pool);
  if (!group) return null;
  const fiveHour = bucketForWindow(group, "5h");
  const weekly = bucketForWindow(group, "weekly");
  const parts: string[] = [];
  if (fiveHour?.remainingFraction !== null && fiveHour?.remainingFraction !== undefined) {
    parts.push(`5H ${percent(fiveHour.remainingFraction, locale)}`);
  }
  if (weekly?.remainingFraction !== null && weekly?.remainingFraction !== undefined) {
    parts.push(`7D ${percent(weekly.remainingFraction, locale)}`);
  }
  if (parts.length === 0) {
    let minBucket: QuotaBucket | null = null;
    for (const bucket of group.buckets) {
      if (bucket.disabled || bucket.remainingFraction === null) continue;
      if (!minBucket || bucket.remainingFraction < (minBucket.remainingFraction ?? Infinity)) {
        minBucket = bucket;
      }
    }
    if (minBucket && minBucket.remainingFraction !== null) {
      parts.push(`${minBucket.window.toUpperCase()} ${percent(minBucket.remainingFraction, locale)}`);
    }
  }
  return parts.length > 0 ? parts.join(" / ") : null;
}

/**
 * The lowest remaining fraction among `model`'s enabled quota buckets on `account`, formatted as a
 * percent: the one number the composer toolbar shows. `compactQuotaSummary` has the full breakdown.
 */
export function tightestQuotaPercent(
  account: AccountSummary,
  model: string | null | undefined,
  locale: string,
): string | null {
  if (account.status !== "signed-in" || !account.quota?.length) return null;
  const group = groupForPool(account.quota, quotaPoolForModel(model));
  if (!group) return null;
  let lowest: number | null = null;
  for (const bucket of group.buckets) {
    if (bucket.disabled || bucket.remainingFraction === null) continue;
    if (lowest === null || bucket.remainingFraction < lowest) lowest = bucket.remainingFraction;
  }
  return lowest === null ? null : percent(lowest, locale);
}

/** Active cooldown affecting `model`'s quota pool on `account`, or null. */
export function activeCooldownForModel(
  account: AccountSummary,
  model: string | null | undefined,
  now = Date.now(),
): AccountCooldown | null {
  const pool = model?.trim() ? quotaPoolForModel(model) : "unknown";
  for (const entry of account.cooldowns) {
    if (Date.parse(entry.until) <= now) continue;
    if (entry.pool === "all" || entry.pool === pool) return entry;
  }
  return null;
}

/**
 * Client-side preview matching the server's `pickBestSync` eligibility & strategy rules
 * so draft composers reflect the exact account Auto routing will pick for `model`.
 */
export function pickBestLocal(
  accounts: readonly AccountSummary[],
  model: string | null | undefined,
  strategy: FallbackStrategy,
  now = Date.now(),
): AccountSummary | null {
  const hasModel = Boolean(model && model.trim());
  const pool = hasModel ? quotaPoolForModel(model) : null;
  const candidates: Array<{ account: AccountSummary; orderIndex: number; score: number; soonestReset: number }> = [];
  for (let index = 0; index < accounts.length; index += 1) {
    const account = accounts[index]!;
    if (!account.usable || !account.fallbackEnabled || account.status === "signed-out" || isProbeTimedOut(account)) continue;
    if (activeCooldownForModel(account, model, now)) continue;
    if (hasModel && accountSupportsModel(account, model) === false) continue;
    const score = poolRemainingFraction(account.quota, pool, now);
    if (hasModel && score >= 0 && score <= 0.001) continue;
    candidates.push({
      account,
      orderIndex: index,
      score,
      soonestReset: poolSoonestReset(account.quota, pool, now),
    });
  }
  if (!candidates.length) return null;
  if (strategy === "quota") {
    candidates.sort((a, b) => b.score - a.score || a.orderIndex - b.orderIndex);
  } else if (strategy === "reset") {
    candidates.sort((a, b) => a.soonestReset - b.soonestReset || b.score - a.score || a.orderIndex - b.orderIndex);
  }
  return candidates[0]!.account;
}
