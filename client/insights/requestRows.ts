import type { ConversationRequestRow } from "../../shared/contracts";

/** output / generationSeconds; null when the row has no streaming time. */
export function requestTps(row: Pick<ConversationRequestRow, "output" | "generationSeconds">): number | null {
  return row.generationSeconds !== null && row.generationSeconds > 0 ? row.output / row.generationSeconds : null;
}

/** cached / (input + cached); null when the row has no prompt tokens. */
export function requestCacheHit(row: Pick<ConversationRequestRow, "input" | "cached">): number | null {
  const prompt = row.input + row.cached;
  return prompt > 0 ? row.cached / prompt : null;
}
