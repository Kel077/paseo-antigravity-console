import type { WeeklyWindow } from "../shared/contracts";
import type { QuotaSnapshot } from "./accountHistory";

const WEEK = 7 * 86_400_000;
type Pool = WeeklyWindow["pools"][number];

function poolKey(text: string): string | null {
  if (/claude|gpt|3p|third[ -]?party/i.test(text)) return "third-party";
  if (/argon/i.test(text)) return "argon";
  if (/gemini|orchestrator/i.test(text)) return "gemini";
  return null;
}

export function resolveWeeklyQuotaWindow(accountId: string | null, quota: QuotaSnapshot | null, now: number): WeeklyWindow {
  const byKey = new Map<string, Pool>();
  for (const group of quota?.quota ?? []) {
    for (const bucket of group.buckets) {
      if (bucket.disabled || (bucket.window.toLowerCase() !== "weekly" && !/weekly/i.test(bucket.id))) continue;
      const key = poolKey(group.name + " " + bucket.id) ?? (group.name || bucket.id);
      const label = key === "gemini" ? "Gemini" : key === "argon" ? "Argon" : key === "third-party" ? "Claude / GPT" : key;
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
  let key = poolKey(model);
  if (key === "argon" && !period.pools.some(pool => pool.key === "argon")) key = "gemini";
  const pool = period.pools.find(p => p.key === key);
  return pool && pool.status !== "unavailable" && billedAt < pool.start ? null : billedAt;
}
