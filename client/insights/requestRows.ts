import type { ConversationRequestRow } from "../../shared/contracts";

/**
 * The one speed definition shared by request rows and aggregate totals: output tokens over
 * first-token plus streaming time. Aggregates pass compaction output so it is excluded first.
 * Null when either timing is missing or the two add up to zero.
 */
export function speedTps(
  output: number,
  firstTokenSeconds: number | null,
  generationSeconds: number | null,
  compactionOutput = 0,
): number | null {
  if (firstTokenSeconds === null || generationSeconds === null) return null;
  const seconds = firstTokenSeconds + generationSeconds;
  return seconds > 0 ? (output - compactionOutput) / seconds : null;
}

/** Speed of one request row: output / (firstTokenSeconds + generationSeconds). */
export function requestTps(
  row: Pick<ConversationRequestRow, "output" | "firstTokenSeconds" | "generationSeconds">,
): number | null {
  return speedTps(row.output, row.firstTokenSeconds, row.generationSeconds);
}

/** cached / (input + cached); null when the row has no prompt tokens. */
export function requestCacheHit(row: Pick<ConversationRequestRow, "input" | "cached">): number | null {
  const prompt = row.input + row.cached;
  return prompt > 0 ? row.cached / prompt : null;
}
