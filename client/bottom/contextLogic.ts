import type { AgentTelemetry, ContextCategory, ContextUsage } from "../../shared/contracts";
import { percent, tokens } from "../format";

export type ContextTone = "neutral" | "accent" | "warning" | "danger";

export const NEAR_COMPACTION_THRESHOLD = 0.85;

/** Mirrors `usedTone` from client/theme.ts without importing react-native so Node tests can run. */
export function contextUsedTone(fraction: number | null): ContextTone {
  if (fraction === null) return "neutral";
  if (fraction < 0.6) return "accent";
  if (fraction < NEAR_COMPACTION_THRESHOLD) return "warning";
  return "danger";
}

export interface ContextStatusSummary {
  fraction: number | null;
  tone: ContextTone;
  nearCompaction: boolean;
  compacted: boolean;
  usedText: string;
  pctText: string | null;
}

export function getContextStatus(
  usage: Pick<ContextUsage, "used" | "size" | "sizeSource" | "compactedSinceLastCall">,
  locale: string,
): ContextStatusSummary {
  const fraction = usage.size ? usage.used / usage.size : null;
  const compacted = usage.compactedSinceLastCall;
  // While compactedSinceLastCall is true, `used` still reflects the pre-compaction size until the
  // next model call completes, so keep tone neutral and suppress the pre-compaction alert.
  const tone = compacted ? "neutral" : contextUsedTone(fraction);
  const nearCompaction =
    !compacted &&
    fraction !== null &&
    fraction >= NEAR_COMPACTION_THRESHOLD &&
    usage.sizeSource === "limit";
  return {
    fraction,
    tone,
    nearCompaction,
    compacted,
    usedText: tokens(usage.used),
    pctText: fraction !== null ? percent(fraction, locale) : null,
  };
}

export interface ContextPopoverSnapshot {
  source: "telemetry" | "usage";
  used: number;
  size: number | null;
  sizeSource: ContextUsage["sizeSource"];
  compactedSinceLastCall: boolean;
  breakdown: readonly ContextCategory[] | null;
  compactionsCount: number;
  lastAfterRequests: number | null;
  modelLabel: string | null;
  updatedAt: string | null;
  conversationId: string | null;
  fallbackUsage: { cached: number; input: number; output: number } | null;
}

/** Picks one coherent snapshot for the context popover: telemetry once loaded, else contextStore. */
export function resolveContextPopoverSnapshot(
  usage: ContextUsage,
  telemetry: AgentTelemetry | null,
): ContextPopoverSnapshot {
  if (telemetry) {
    return {
      source: "telemetry",
      used: telemetry.context.used,
      size: telemetry.context.size,
      sizeSource: telemetry.context.sizeSource,
      compactedSinceLastCall: telemetry.context.compactedSinceLastCall,
      breakdown: telemetry.context.breakdown,
      compactionsCount: telemetry.compactions.count,
      lastAfterRequests: telemetry.compactions.lastAfterRequests,
      modelLabel: telemetry.byModel[0]?.label ?? null,
      updatedAt: telemetry.updatedAt,
      conversationId: telemetry.conversationId,
      fallbackUsage: null,
    };
  }
  return {
    source: "usage",
    used: usage.used,
    size: usage.size,
    sizeSource: usage.sizeSource,
    compactedSinceLastCall: usage.compactedSinceLastCall,
    breakdown: null,
    compactionsCount: usage.session?.compactions ?? 0,
    lastAfterRequests: null,
    modelLabel: usage.model,
    updatedAt: usage.updatedAt,
    conversationId: null,
    fallbackUsage: { cached: usage.cached, input: usage.input, output: usage.output },
  };
}

export type ContextCategoryKey =
  | "chatMessages"
  | "tools"
  | "mcpTools"
  | "skills"
  | "rules"
  | "systemPrompt"
  | "subagents"
  | "plugins"
  | "memories"
  | "unspecified"
  | "paseoInjected";

const CATEGORY_KEY_BY_RAW: Readonly<Record<string, ContextCategoryKey>> = {
  "chat messages": "chatMessages",
  tools: "tools",
  "mcp tools": "mcpTools",
  skills: "skills",
  rules: "rules",
  "system prompt": "systemPrompt",
  subagents: "subagents",
  plugins: "plugins",
  memories: "memories",
  "memory files": "memories",
  unspecified: "unspecified",
  acp_system_prompt: "paseoInjected",
};

/** Maps agy's raw category label to a translation key suffix, or null for unknown labels. */
export function contextCategoryKey(rawLabel: string): ContextCategoryKey | null {
  return CATEGORY_KEY_BY_RAW[rawLabel.trim().toLowerCase()] ?? null;
}

export interface NormalizedContextCategory {
  id: string;
  rawLabel: string;
  key: ContextCategoryKey | null;
  tokens: number;
  isPaseoInjected: boolean;
}

/**
 * Normalizes agy context categories:
 * - Extracts `acp_system_prompt` child under `Unspecified` into its own `Paseo injected` row
 * - Deducts extracted tokens from `Unspecified` and omits `Unspecified` if 0 remains
 * - Sorts descending by tokens
 */
export function normalizeContextBreakdown(
  breakdown: readonly ContextCategory[],
): NormalizedContextCategory[] {
  const result: NormalizedContextCategory[] = [];
  let paseoInjectedTokens = 0;

  for (const category of breakdown) {
    const normalizedLabel = category.label.trim().toLowerCase();
    if (normalizedLabel === "unspecified") {
      let extracted = 0;
      for (const child of category.children) {
        if (child.label.trim().toLowerCase() === "acp_system_prompt") {
          extracted += child.tokens;
        }
      }
      paseoInjectedTokens += extracted;
      const remaining = Math.max(0, category.tokens - extracted);
      if (remaining > 0) {
        result.push({
          id: `cat:${category.label}`,
          rawLabel: category.label,
          key: contextCategoryKey(category.label),
          tokens: remaining,
          isPaseoInjected: false,
        });
      }
    } else if (category.tokens > 0) {
      result.push({
        id: `cat:${category.label}`,
        rawLabel: category.label,
        key: contextCategoryKey(category.label),
        tokens: category.tokens,
        isPaseoInjected: false,
      });
    }
  }

  if (paseoInjectedTokens > 0) {
    result.push({
      id: "cat:acp_system_prompt",
      rawLabel: "acp_system_prompt",
      key: "paseoInjected",
      tokens: paseoInjectedTokens,
      isPaseoInjected: true,
    });
  }

  result.sort((a, b) => b.tokens - a.tokens);
  return result;
}
