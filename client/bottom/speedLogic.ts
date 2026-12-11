import { safeLocale } from "../format";

export type CacheTier = "warm" | "cooling" | "stale";
export type CacheTone = "success" | "warning" | "neutral";

export interface CacheStatus {
  tier: CacheTier;
  tone: CacheTone;
  ageSeconds: number;
}

export const CACHE_WARM_LIMIT_SECONDS = 180;
export const CACHE_COOLING_LIMIT_SECONDS = 300;

/**
 * Classifies estimated prompt cache freshness from `now - lastCall.endAt`:
 * - `< 180s`: warm (success)
 * - `< 300s`: cooling (warning)
 * - `>= 300s`: stale / likely expired (neutral)
 */
export function classifyCacheStatus(endAt: number, now: number): CacheStatus {
  const ageSeconds = Math.max(0, (now - endAt) / 1000);
  if (ageSeconds < CACHE_WARM_LIMIT_SECONDS) {
    return { tier: "warm", tone: "success", ageSeconds };
  }
  if (ageSeconds < CACHE_COOLING_LIMIT_SECONDS) {
    return { tier: "cooling", tone: "warning", ageSeconds };
  }
  return { tier: "stale", tone: "neutral", ageSeconds };
}

export interface SpeedDelta {
  direction: "above" | "below" | "even";
  pct: number;
  tone: "success" | "warning" | "neutral";
}

export function speedVsAverage(currentTps: number | null, avgTps: number | null): SpeedDelta | null {
  if (currentTps === null || avgTps === null || avgTps <= 0) return null;
  const diffRatio = (currentTps - avgTps) / avgTps;
  const pct = Math.round(Math.abs(diffRatio) * 100);
  if (pct === 0) return { direction: "even", pct: 0, tone: "neutral" };
  return diffRatio > 0
    ? { direction: "above", pct, tone: "success" }
    : { direction: "below", pct, tone: "warning" };
}

/** Formats duration in compact readable units, e.g. "1分12秒" / "1m 12s". */
export function formatDurationCompact(totalSeconds: number, locale: string): string {
  const rounded = Math.max(0, Math.round(totalSeconds));
  const zh = safeLocale(locale).toLowerCase().startsWith("zh");
  if (rounded < 60) {
    return zh ? `${rounded}秒` : `${rounded}s`;
  }
  const minutes = Math.floor(rounded / 60);
  const seconds = rounded % 60;
  if (minutes < 60) {
    if (seconds === 0) return zh ? `${minutes}分` : `${minutes}m`;
    return zh ? `${minutes}分${seconds}秒` : `${minutes}m ${seconds}s`;
  }
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  if (remMinutes === 0) return zh ? `${hours}小时` : `${hours}h`;
  return zh ? `${hours}小时${remMinutes}分` : `${hours}h ${remMinutes}m`;
}

/** Formats sub-minute latency/streaming seconds with 1 decimal ("1.1 秒" / "1.1s"). */
export function formatLatencySeconds(seconds: number, locale: string): string {
  const zh = safeLocale(locale).toLowerCase().startsWith("zh");
  const text = Math.max(0, seconds).toFixed(1);
  return zh ? `${text} 秒` : `${text}s`;
}
