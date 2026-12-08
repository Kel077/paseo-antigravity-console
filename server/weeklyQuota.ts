import {
  isWeeklyQuotaBucket,
  resolveWeeklyBucketPoolKey,
  weeklyPoolKey,
  type EstimateConfidence,
  type EstimateSource,
  type WeeklyPoolEstimate,
  type WeeklyWindow,
} from "../shared/contracts";
export { weeklyPoolKey };
import type { QuotaCheckpoint, QuotaCycleRecord, QuotaSnapshot } from "./accountHistory";

const WEEK = 7 * 86_400_000;
const ACTIVE_PADDING_MS = 5 * 60_000;
const EXTERNAL_GAP_THRESHOLD = 0.015;
const MIN_FRACTION_DELTA = 0.01;
const MIN_REQUESTS = 3;
const MEDIUM_FRACTION_DELTA = 0.03;
const MEDIUM_REQUESTS = 8;
const HIGH_FRACTION_DELTA = 0.1;
const HIGH_REQUESTS = 25;
const UNPRICED_RATIO_LIMIT = 0.2;
const HISTORY_LOOKBACK_MS = 21 * 86_400_000;

const POOL_ORDER: Record<string, number> = {
  gemini: 0,
  argon: 1,
  "third-party": 2,
};

type Pool = WeeklyWindow["pools"][number];

export interface EstimateCallInput {
  at: number;
  generationSeconds: number;
  modelText: string;
  input: number;
  cached: number;
  output: number;
  cost: number | null;
  /** Optional cost recomputed at current effective rates for historical-cycle fallback. */
  currentCost?: number | null;
  origin: "cli" | "ide";
}

interface NormalizedCycle {
  poolKey: string;
  resetAt: number;
  plan: string | null;
  points: QuotaCheckpoint[];
}

interface PreparedCall extends EstimateCallInput {
  billedAt: number;
  tokens: number;
  poolKey: string | null;
}

interface CycleEvaluation {
  netFractionDelta: number;
  sampledRequests: number;
  sampledCostUsd: number;
  sampledTokens: number;
  excludedExternalFraction: number;
  blockedByUnpriced: boolean;
  limitUsd: number | null;
  limitTokens: number | null;
  confidence: EstimateConfidence;
}

export function resolveModelWeeklyPool(modelText: string, hasArgonPool: boolean): string | null {
  const key = weeklyPoolKey(modelText);
  if (key === "argon" && !hasArgonPool) return "gemini";
  return key;
}

function poolLabel(key: string): string {
  if (key === "gemini") return "Gemini";
  if (key === "argon") return "Argon";
  if (key === "third-party") return "Claude / GPT";
  return key;
}

export function resolveWeeklyQuotaWindow(accountId: string | null, quota: QuotaSnapshot | null, now: number): WeeklyWindow {
  const byKey = new Map<string, Pool>();
  for (const group of quota?.quota ?? []) {
    for (const bucket of group.buckets) {
      if (bucket.disabled || !isWeeklyQuotaBucket(bucket.window, bucket.id)) continue;
      const key = resolveWeeklyBucketPoolKey(group.name, bucket.id);
      const label = poolLabel(key);
      const reset = Date.parse(bucket.resetTime ?? "");
      const pool: Pool = { key, label, start: now - WEEK, resetAt: null, status: "unavailable" };
      if (reset > now && reset - WEEK <= now) {
        pool.status = "active";
        pool.start = reset - WEEK;
        pool.resetAt = reset;
      } else if (reset <= now && reset > now - WEEK) {
        // The previous cycle ended. Its reset is a lower bound until the next cycle is observed.
        pool.status = "expired";
        pool.start = reset;
        pool.resetAt = reset;
      } else if (!Number.isFinite(reset) && bucket.remainingFraction === 1 && quota &&
          quota.checkedAt <= now && quota.checkedAt >= now - WEEK) {
        pool.status = "unstarted";
        pool.start = quota.checkedAt;
      }
      const previous = byKey.get(key);
      const priority = { unavailable: 0, expired: 1, unstarted: 2, active: 3 };
      if (!previous || priority[pool.status] > priority[previous.status]) byKey.set(key, pool);
    }
  }
  const pools = [...byKey.values()];
  const active = pools.filter(p => p.status === "active");
  let status: WeeklyWindow["status"] = "unavailable";
  if (active.length) status = "active";
  else if (pools.length && pools.every(p => p.status === "unstarted")) status = "unstarted";
  else if (pools.length && pools.every(p => p.status !== "unavailable")) status = "expired";
  const starts = pools.filter(p => p.status !== "unavailable").map(p => p.start);
  return {
    accountId, status, pools, windowEnd: now,
    windowStart: status === "unavailable" ? now - WEEK : Math.min(...starts),
    resetAt: active.length ? Math.min(...active.map(p => p.resetAt!)) : null,
  };
}

/** Attribute by start time, but bill into a weekly pool at completion. */
export function weeklyBillingTime(period: WeeklyWindow, at: number, generationSeconds: number, model: string): number | null {
  const billedAt = at + Math.max(0, generationSeconds) * 1000;
  if (billedAt > period.windowEnd || billedAt < period.windowStart) return null;
  const key = resolveModelWeeklyPool(model, period.pools.some(pool => pool.key === "argon"));
  const pool = period.pools.find(p => p.key === key);
  return pool && pool.status !== "unavailable" && billedAt < pool.start ? null : billedAt;
}

function normalizeCycles(
  cycles: readonly QuotaCycleRecord[],
  quota: QuotaSnapshot | null,
): Map<string, NormalizedCycle[]> {
  const merged = new Map<string, { poolKey: string; resetAt: number; plan: string | null; pointMap: Map<number, number> }>();

  const upsert = (poolKey: string, resetAt: number, plan: string | null, points: readonly QuotaCheckpoint[]) => {
    const id = `${poolKey}\0${resetAt}`;
    let entry = merged.get(id);
    if (!entry) {
      entry = { poolKey, resetAt, plan, pointMap: new Map() };
      merged.set(id, entry);
    } else if (!entry.plan && plan) {
      entry.plan = plan;
    }
    for (const point of points) {
      if (!entry.pointMap.has(point.at)) {
        entry.pointMap.set(point.at, point.remainingFraction);
      }
    }
  };

  for (const cycle of cycles) {
    if (!isWeeklyQuotaBucket(cycle.window, cycle.bucketId)) continue;
    const poolKey = weeklyPoolKey(cycle.bucketId) ?? cycle.bucketId;
    upsert(poolKey, cycle.resetAt, cycle.plan, cycle.points);
  }

  if (quota) {
    for (const group of quota.quota) {
      for (const bucket of group.buckets) {
        if (bucket.disabled || !isWeeklyQuotaBucket(bucket.window, bucket.id)) continue;
        if (bucket.remainingFraction === null) continue;
        const resetAt = Date.parse(bucket.resetTime ?? "");
        if (!Number.isFinite(resetAt) || resetAt <= 0) continue;
        const poolKey = resolveWeeklyBucketPoolKey(group.name, bucket.id);
        if (!merged.has(`${poolKey}\0${resetAt}`)) {
          upsert(poolKey, resetAt, quota.plan, [{ at: quota.checkedAt, remainingFraction: bucket.remainingFraction }]);
        }
      }
    }
  }

  const byPool = new Map<string, NormalizedCycle[]>();
  for (const entry of merged.values()) {
    const points = [...entry.pointMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([at, remainingFraction]) => ({ at, remainingFraction }));
    const list = byPool.get(entry.poolKey) ?? [];
    list.push({ poolKey: entry.poolKey, resetAt: entry.resetAt, plan: entry.plan, points });
    byPool.set(entry.poolKey, list);
  }
  for (const list of byPool.values()) {
    list.sort((a, b) => b.resetAt - a.resetAt);
  }
  return byPool;
}

function pickActiveQuotaBucket(quota: QuotaSnapshot | null, poolKey: string) {
  if (!quota) return null;
  let picked: QuotaSnapshot["quota"][number]["buckets"][number] | null = null;
  for (const group of quota.quota) {
    for (const bucket of group.buckets) {
      if (bucket.disabled || !isWeeklyQuotaBucket(bucket.window, bucket.id)) continue;
      const key = resolveWeeklyBucketPoolKey(group.name, bucket.id);
      if (key !== poolKey) continue;
      if (!picked) {
        picked = bucket;
        continue;
      }
      if (
        bucket.remainingFraction !== null &&
        (picked.remainingFraction === null || bucket.remainingFraction < picked.remainingFraction)
      ) {
        picked = bucket;
      }
    }
  }
  return picked;
}

function plansCompatible(currentPlan: string | null, historyPlan: string | null): boolean {
  const a = currentPlan?.trim().toLowerCase() ?? "";
  const b = historyPlan?.trim().toLowerCase() ?? "";
  return a.length > 0 && b.length > 0 && a === b;
}

function evaluateCycle(
  resetAt: number,
  points: readonly QuotaCheckpoint[],
  samePoolCycles: readonly NormalizedCycle[],
  poolCalls: readonly PreparedCall[],
  now: number,
  useCurrentCost: boolean,
): CycleEvaluation {
  const baseStart = resetAt - WEEK;
  let effectiveStart = baseStart;
  for (const other of samePoolCycles) {
    if (other.resetAt === resetAt || other.resetAt >= resetAt) continue;
    const otherLastAt = other.points.length > 0 ? other.points[other.points.length - 1]!.at : 0;
    if (other.resetAt > baseStart || otherLastAt > baseStart) {
      const boundary = otherLastAt > 0 ? Math.min(other.resetAt, otherLastAt) : other.resetAt;
      if (boundary > effectiveStart && boundary < resetAt) {
        effectiveStart = boundary;
      }
    }
  }

  const upperBound = Math.min(resetAt, now);
  const pts = points.filter((p) => p.at > effectiveStart && p.at <= upperBound);
  if (pts.length === 0) {
    return {
      netFractionDelta: 0,
      sampledRequests: 0,
      sampledCostUsd: 0,
      sampledTokens: 0,
      excludedExternalFraction: 0,
      blockedByUnpriced: false,
      limitUsd: null,
      limitTokens: null,
      confidence: "insufficient",
    };
  }

  const anchors: QuotaCheckpoint[] = [{ at: effectiveStart, remainingFraction: 1 }, ...pts];
  const segments: Array<{ startIdx: number; endIdx: number; active: boolean }> = [];
  for (let i = 1; i < anchors.length; i += 1) {
    const tPrev = anchors[i - 1]!.at;
    const tCurr = anchors[i]!.at;
    let active = false;
    for (const call of poolCalls) {
      if (call.at - ACTIVE_PADDING_MS <= tCurr && call.billedAt + ACTIVE_PADDING_MS >= tPrev) {
        active = true;
        break;
      }
    }
    const lastSeg = segments[segments.length - 1];
    if (lastSeg && lastSeg.active === active) {
      lastSeg.endIdx = i;
    } else {
      segments.push({ startIdx: i - 1, endIdx: i, active });
    }
  }

  let netFractionDelta = 0;
  let excludedExternalFraction = 0;
  let sampledCostUsd = 0;
  let sampledTokens = 0;
  let sampledRequests = 0;
  let unpricedRequests = 0;

  for (const macro of segments) {
    const startAnchor = anchors[macro.startIdx]!;
    const endAnchor = anchors[macro.endIdx]!;
    const tA = startAnchor.at;
    const tB = endAnchor.at;
    const dFrac = startAnchor.remainingFraction - endAnchor.remainingFraction;

    if (!macro.active) {
      if (dFrac >= EXTERNAL_GAP_THRESHOLD) {
        excludedExternalFraction += dFrac;
      } else if (dFrac <= -EXTERNAL_GAP_THRESHOLD) {
        // Silent jump upward indicates a reset/adjustment outside local requests.
      } else {
        netFractionDelta += dFrac;
      }
      continue;
    }

    netFractionDelta += dFrac;
    const inclusiveStart = tA === effectiveStart;
    for (const call of poolCalls) {
      const inRange = inclusiveStart
        ? call.billedAt >= tA && call.billedAt <= tB
        : call.billedAt > tA && call.billedAt <= tB;
      if (!inRange) continue;
      const callCost = useCurrentCost && call.currentCost !== undefined ? call.currentCost : call.cost;
      if (callCost !== null) {
        sampledCostUsd += callCost;
        sampledTokens += call.tokens;
        sampledRequests += 1;
      } else {
        unpricedRequests += 1;
      }
    }
  }

  const totalSampled = sampledRequests + unpricedRequests;
  const blockedByUnpriced = unpricedRequests > 0 && unpricedRequests / totalSampled > UNPRICED_RATIO_LIMIT;

  let limitUsd: number | null = null;
  let limitTokens: number | null = null;
  let confidence: EstimateConfidence = "insufficient";
  if (!blockedByUnpriced && netFractionDelta >= MIN_FRACTION_DELTA && sampledRequests >= MIN_REQUESTS && sampledCostUsd > 0) {
    limitUsd = sampledCostUsd / netFractionDelta;
    limitTokens = sampledTokens / netFractionDelta;
    if (netFractionDelta >= HIGH_FRACTION_DELTA && sampledRequests >= HIGH_REQUESTS) {
      confidence = "high";
    } else if (netFractionDelta >= MEDIUM_FRACTION_DELTA && sampledRequests >= MEDIUM_REQUESTS) {
      confidence = "medium";
    } else {
      confidence = "low";
    }
  }

  return {
    netFractionDelta,
    sampledRequests,
    sampledCostUsd,
    sampledTokens,
    excludedExternalFraction,
    blockedByUnpriced,
    limitUsd,
    limitTokens,
    confidence,
  };
}

export function estimateWeeklyPools(
  email: string,
  quota: QuotaSnapshot | null,
  cycles: readonly QuotaCycleRecord[],
  calls: readonly EstimateCallInput[],
  now: number,
): WeeklyPoolEstimate[] {
  const weeklyWindow = resolveWeeklyQuotaWindow(email, quota, now);
  const cyclesByPool = normalizeCycles(cycles, quota);

  const poolMap = new Map<string, Pool>(weeklyWindow.pools.map((pool) => [pool.key, pool]));
  if (poolMap.size === 0) {
    const cutoff = now - HISTORY_LOOKBACK_MS;
    for (const [poolKey, list] of cyclesByPool) {
      const recent = list.find((c) => c.resetAt > cutoff);
      if (!recent) continue;
      const pool: Pool = { key: poolKey, label: poolLabel(poolKey), start: now - WEEK, resetAt: null, status: "unavailable" };
      if (recent.resetAt > now && recent.resetAt - WEEK <= now) {
        pool.status = "active";
        pool.start = recent.resetAt - WEEK;
        pool.resetAt = recent.resetAt;
      } else if (recent.resetAt <= now && recent.resetAt > now - WEEK) {
        pool.status = "expired";
        pool.start = recent.resetAt;
        pool.resetAt = recent.resetAt;
      }
      poolMap.set(poolKey, pool);
    }
  }

  if (poolMap.size === 0) return [];

  const pools = [...poolMap.values()].sort((a, b) => {
    const orderA = POOL_ORDER[a.key] ?? 99;
    const orderB = POOL_ORDER[b.key] ?? 99;
    if (orderA !== orderB) return orderA - orderB;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });

  const hasArgonPool = pools.some((pool) => pool.key === "argon");
  const callsByPool = new Map<string, PreparedCall[]>();
  for (const call of calls) {
    const poolKey = resolveModelWeeklyPool(call.modelText, hasArgonPool);
    if (!poolKey) continue;
    const prepared: PreparedCall = {
      ...call,
      billedAt: call.at + Math.max(0, call.generationSeconds) * 1000,
      tokens: call.input + call.cached + call.output,
      poolKey,
    };
    const bucket = callsByPool.get(poolKey) ?? [];
    bucket.push(prepared);
    callsByPool.set(poolKey, bucket);
  }

  const results: WeeklyPoolEstimate[] = [];
  for (const pool of pools) {
    const samePoolCycles = cyclesByPool.get(pool.key) ?? [];
    const poolCalls = callsByPool.get(pool.key) ?? [];
    const activeBucket = pickActiveQuotaBucket(quota, pool.key);
    const currentCycle = pool.resetAt !== null ? samePoolCycles.find((c) => c.resetAt === pool.resetAt) : undefined;
    let lastCyclePoint: QuotaCheckpoint | null = null;
    if (currentCycle) {
      for (let i = currentCycle.points.length - 1; i >= 0; i -= 1) {
        if (currentCycle.points[i]!.at <= now) {
          lastCyclePoint = currentCycle.points[i]!;
          break;
        }
      }
    }

    let remainingFraction: number | null = null;
    let observedAt: number | null = null;
    if (pool.status === "unstarted") {
      remainingFraction = 1;
      observedAt = quota?.checkedAt ?? null;
    } else if (pool.status === "active") {
      if (lastCyclePoint) {
        remainingFraction = lastCyclePoint.remainingFraction;
        observedAt = lastCyclePoint.at;
      } else if (activeBucket && activeBucket.remainingFraction !== null && quota) {
        remainingFraction = activeBucket.remainingFraction;
        observedAt = quota.checkedAt;
      }
    }

    const origins = {
      cli: { requests: 0, tokens: 0, costUsd: 0 },
      ide: { requests: 0, tokens: 0, costUsd: 0 },
    };
    let livePricedTokens = 0;
    let livePricedCostUsd = 0;
    if (pool.status !== "unavailable") {
      for (const call of poolCalls) {
        if (call.billedAt >= pool.start && call.billedAt <= now) {
          const target = origins[call.origin];
          target.requests += 1;
          target.tokens += call.tokens;
          if (call.cost !== null) {
            target.costUsd += call.cost;
            livePricedTokens += call.tokens;
            livePricedCostUsd += call.cost;
          }
        }
      }
    }

    let currentEval: CycleEvaluation | null = null;
    if (pool.status === "active" && pool.resetAt !== null && currentCycle) {
      currentEval = evaluateCycle(pool.resetAt, currentCycle.points, samePoolCycles, poolCalls, now, false);
    }

    let estimatedLimitUsd: number | null = null;
    let rawLimitTokens: number | null = null;
    let confidence: EstimateConfidence = "insufficient";
    let source: EstimateSource = "none";
    let sampledFractionDelta = Math.max(0, currentEval?.netFractionDelta ?? 0);
    let sampledRequests = currentEval?.sampledRequests ?? 0;
    let sampledCostUsd = currentEval?.sampledCostUsd ?? 0;
    let excludedExternalFraction = currentEval?.excludedExternalFraction ?? 0;
    const blockedByUnpriced = currentEval?.blockedByUnpriced ?? false;

    if (currentEval && currentEval.limitUsd !== null) {
      estimatedLimitUsd = currentEval.limitUsd;
      rawLimitTokens = currentEval.limitTokens;
      confidence = currentEval.confidence;
      source = "current";
    } else if (!blockedByUnpriced) {
      const maxResetAt = pool.status === "active" && pool.resetAt !== null ? pool.resetAt - 1 : now + WEEK;
      const minResetAt = now - HISTORY_LOOKBACK_MS;
      for (const candidate of samePoolCycles) {
        if (candidate.resetAt > maxResetAt || candidate.resetAt <= minResetAt) continue;
        if (!plansCompatible(quota?.plan ?? null, candidate.plan)) continue;
        const histEval = evaluateCycle(candidate.resetAt, candidate.points, samePoolCycles, poolCalls, now, true);
        if (
          !histEval.blockedByUnpriced &&
          histEval.netFractionDelta >= MEDIUM_FRACTION_DELTA &&
          histEval.sampledRequests >= MEDIUM_REQUESTS &&
          histEval.sampledCostUsd > 0 &&
          histEval.limitUsd !== null
        ) {
          estimatedLimitUsd = histEval.limitUsd;
          rawLimitTokens = livePricedCostUsd > 0 && livePricedTokens > 0
            ? estimatedLimitUsd * (livePricedTokens / livePricedCostUsd)
            : histEval.limitTokens;
          confidence = histEval.confidence === "high" ? "medium" : histEval.confidence;
          source = "historical";
          sampledFractionDelta = Math.max(0, histEval.netFractionDelta);
          sampledRequests = histEval.sampledRequests;
          sampledCostUsd = histEval.sampledCostUsd;
          excludedExternalFraction = histEval.excludedExternalFraction;
          break;
        }
      }
    }

    const remainingUsd = estimatedLimitUsd !== null && remainingFraction !== null
      ? estimatedLimitUsd * remainingFraction
      : null;
    const estimatedLimitTokens = estimatedLimitUsd !== null && rawLimitTokens !== null
      ? Math.round(rawLimitTokens)
      : null;
    const remainingTokens = estimatedLimitUsd !== null && rawLimitTokens !== null && remainingFraction !== null
      ? Math.round(rawLimitTokens * remainingFraction)
      : null;

    results.push({
      pool: pool.key,
      label: pool.label,
      status: pool.status,
      start: pool.start,
      resetAt: pool.resetAt,
      remainingFraction,
      observedAt,
      estimatedLimitUsd,
      remainingUsd,
      estimatedLimitTokens,
      remainingTokens,
      confidence,
      source,
      sampledFractionDelta,
      sampledRequests,
      sampledCostUsd,
      excludedExternalFraction,
      ...(blockedByUnpriced ? { blockedByUnpriced: true } : {}),
      origins,
    });
  }

  return results;
}
