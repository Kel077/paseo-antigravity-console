import type { ModelFamily, OrchestratorState } from "../shared/contracts";

export const ORCHESTRATOR_QUERY_KEY = ["antigravity-accounts", "orchestrator"] as const;

/** "Gemini 4 Carbon (High)" → "Carbon High". */
export function shortModelLabel(label: string): string {
  return label
    .replace(/^Gemini\s+4\s+/i, "")
    .replace(/^Gemini\s+/i, "")
    .replace(/^Claude\s+/i, "")
    .replace(/\s*\(([^()]+)\)\s*$/, " $1")
    .trim();
}

export interface OrchestratorPreset {
  id: "default" | "quality" | "balanced";
  planner: string | null;
  executor: string | null;
}

function pickVariant(
  families: readonly ModelFamily[],
  familyIds: readonly string[],
  efforts: readonly string[],
): string | null {
  for (const id of familyIds) {
    const family = families.find((entry) => entry.id === id);
    if (!family?.variants.length) continue;
    for (const effort of efforts) {
      const variant = family.variants.find((item) => item.id.endsWith(`-${effort}`));
      if (variant) return variant.label;
    }
    return family.variants[family.variants.length - 1]!.label;
  }
  return null;
}

/** Derives quick presets from the models the user's accounts can actually run. */
export function resolvePresets(state: OrchestratorState): OrchestratorPreset[] {
  const qualityPlanner = pickVariant(state.planners, ["gemini-4-neon", "claude-opus-5-5", "gemini-4-carbon"], ["xhigh", "max", "high"]);
  const qualityExecutor = pickVariant(state.executors, ["gemini-4-hydrogen", "claude-sonnet-5-5"], ["xhigh", "high"]);
  const balancedPlanner = pickVariant(state.planners, ["gemini-4-carbon", "gemini-4-neon", "gemini-4-argon"], ["high", "medium"]);
  const balancedExecutor = pickVariant(state.executors, ["gemini-4-hydrogen", "claude-sonnet-5-5"], ["high", "medium"]);
  const presets: OrchestratorPreset[] = [{ id: "default", planner: null, executor: null }];
  if (qualityPlanner || qualityExecutor) {
    presets.push({ id: "quality", planner: qualityPlanner, executor: qualityExecutor });
  }
  if (
    (balancedPlanner || balancedExecutor) &&
    (balancedPlanner !== qualityPlanner || balancedExecutor !== qualityExecutor)
  ) {
    presets.push({ id: "balanced", planner: balancedPlanner, executor: balancedExecutor });
  }
  return presets;
}
