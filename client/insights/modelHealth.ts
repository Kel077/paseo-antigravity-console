import type { UsageTotals } from "../../shared/contracts";
import { speedTps } from "./requestRows";

export type ModelHealthState = "low-sample" | "errors" | "retries" | "healthy";

export interface ModelHealth {
  requests: number;
  /** 1 − errors/requests; null without requests. */
  successRate: number | null;
  retries: number;
  /** firstTokenSeconds / timedRequests; null without timed requests. */
  firstTokenSeconds: number | null;
  /** (output − compactionOutput) / (firstTokenSeconds + generationSeconds); null when that time sum is 0. */
  tps: number | null;
  /** cached / (input + cached); null when both are zero. */
  cacheHit: number | null;
  state: ModelHealthState;
}

/** Health of one model's usage totals, using the thresholds shown on the usage page. */
export function modelHealth(totals: UsageTotals): ModelHealth {
  const requests = totals.requests;
  const prompt = totals.input + totals.cached;
  let state: ModelHealthState;
  if (requests < 20) state = "low-sample";
  else if (totals.errors / requests > 0.05) state = "errors";
  else if (totals.retries / requests > 0.1) state = "retries";
  else state = "healthy";
  return {
    requests,
    successRate: requests > 0 ? 1 - totals.errors / requests : null,
    retries: totals.retries,
    firstTokenSeconds: totals.timedRequests > 0 ? totals.firstTokenSeconds / totals.timedRequests : null,
    tps: speedTps(totals.output, totals.firstTokenSeconds, totals.generationSeconds, totals.compactionOutput),
    cacheHit: prompt > 0 ? totals.cached / prompt : null,
    state,
  };
}
