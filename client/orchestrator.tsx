import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { memo, useEffect, useRef, useState } from "react";
import { View } from "react-native";
import {
  getOrchestratorRpc,
  setOrchestratorRpc,
  type AccountSummary,
  type ModelFamily,
  type OrchestratorState,
} from "../shared/contracts";
import type { ConsoleVisualTheme } from "./consoleThemes";
import { errorMessage, messages } from "./messages";
import { space, type Colors } from "./theme";
import { Button, Callout, ConsoleSelect, ConsoleSettingsRow, Muted } from "./ui";

const DEFAULT_VALUE = "__default__";
export const ORCHESTRATOR_QUERY_KEY = ["antigravity-accounts", "orchestrator"] as const;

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

function options(families: readonly ModelFamily[], defaultLabel: string) {
  return [
    { value: DEFAULT_VALUE, label: defaultLabel },
    ...families.flatMap((family) => family.variants.map((variant) => ({ value: variant.label, label: variant.label }))),
  ];
}

/** Terminal agy CLI planner and executor rows for the console's settings card. */
export const OrchestratorRows = memo(function OrchestratorRows({
  visual,
  modalColors,
  accounts,
}: {
  visual: ConsoleVisualTheme;
  /** The host's colors, for option lists shown in its Modal. */
  modalColors: Colors;
  accounts: readonly AccountSummary[];
}) {
  const colors = visual.colors;
  const { t } = useTranslation(messages);
  const toast = useToast();
  const cache = useQueryClient();
  const read = useRpc(getOrchestratorRpc);
  const save = useRpc(setOrchestratorRpc);
  const [retrying, setRetrying] = useState(false);
  const accountSig = accounts.map((a) => `${a.id}:${a.status}:${a.email ?? ""}:${a.usable}`).join("|");
  const prevAccountSigRef = useRef(accountSig);
  useEffect(() => {
    if (prevAccountSigRef.current !== accountSig) {
      prevAccountSigRef.current = accountSig;
      void cache.invalidateQueries({ queryKey: ORCHESTRATOR_QUERY_KEY });
    }
  }, [accountSig, cache]);
  const query = useQuery({ queryKey: ORCHESTRATOR_QUERY_KEY, queryFn: () => read({}), staleTime: 60_000 });
  const state = query.data;

  if (query.isError && !state) {
    return (
      <ConsoleSettingsRow visual={visual} label={t("orchestrator.settingsPlanner")} hint={errorMessage(query.error)}>
        <Button
          colors={colors}
          size="sm"
          icon="RefreshCw"
          label={t("retry")}
          loading={query.isFetching}
          onPress={() => void query.refetch()}
        />
      </ConsoleSettingsRow>
    );
  }
  if (!state) return null;
  if (!state.planners.length && !state.executors.length) {
    if (!state.error) return null;
    return (
      <ConsoleSettingsRow visual={visual} label={t("orchestrator.settingsPlanner")} hint={state.error}>
        <Button
          colors={colors}
          size="sm"
          icon="RefreshCw"
          label={t("retry")}
          loading={retrying}
          onPress={() => {
            setRetrying(true);
            void read({ refresh: true })
              .then((next) => {
                cache.setQueryData(ORCHESTRATOR_QUERY_KEY, next);
              })
              .catch((reason: unknown) => toast.error(errorMessage(reason)))
              .finally(() => setRetrying(false));
          }}
        />
      </ConsoleSettingsRow>
    );
  }

  const change = (patch: { planner?: string | null; executor?: string | null }) => {
    void save(patch)
      .then((next) => {
        cache.setQueryData(ORCHESTRATOR_QUERY_KEY, next);
      })
      .catch((reason: unknown) => toast.error(errorMessage(reason)));
  };
  const presets = resolvePresets(state);

  return (
    <>
      <View
        style={{
          paddingHorizontal: space.lg,
          paddingVertical: space.md,
          borderTopWidth: 1,
          borderTopColor: colors.border,
        }}
      >
        <Callout colors={colors} tone="neutral" icon="Terminal" title={t("orchestrator.terminalOnlyTitle")}>
          <Muted colors={colors}>{t("orchestrator.terminalOnlyBody")}</Muted>
        </Callout>
      </View>
      {state.planners.length ? (
        <ConsoleSettingsRow visual={visual} label={t("orchestrator.settingsPlanner")}>
          <ConsoleSelect
            colors={colors}
            modalColors={modalColors}
            title={t("orchestrator.settingsPlanner")}
            value={state.planner ?? DEFAULT_VALUE}
            options={options(state.planners, t("orchestrator.default"))}
            onValueChange={(value) => change({ planner: value === DEFAULT_VALUE ? null : value })}
          />
        </ConsoleSettingsRow>
      ) : null}
      {state.executors.length ? (
        <ConsoleSettingsRow visual={visual} label={t("orchestrator.settingsExecutor")}>
          <ConsoleSelect
            colors={colors}
            modalColors={modalColors}
            title={t("orchestrator.settingsExecutor")}
            value={state.executor ?? DEFAULT_VALUE}
            options={options(state.executors, t("orchestrator.default"))}
            onValueChange={(value) => change({ executor: value === DEFAULT_VALUE ? null : value })}
          />
        </ConsoleSettingsRow>
      ) : null}
      {presets.length > 1 ? (
        <ConsoleSettingsRow visual={visual} label={t("orchestrator.presets")}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
            {presets.map((preset) => {
              const active = state.planner === preset.planner && state.executor === preset.executor;
              const labelKey =
                preset.id === "quality"
                  ? "orchestrator.presetQuality"
                  : preset.id === "balanced"
                    ? "orchestrator.presetBalanced"
                    : "orchestrator.presetDefault";
              return (
                <Button
                  key={preset.id}
                  colors={colors}
                  size="sm"
                  variant={active ? "primary" : "secondary"}
                  label={t(labelKey)}
                  onPress={() => change({ planner: preset.planner, executor: preset.executor })}
                />
              );
            })}
          </View>
        </ConsoleSettingsRow>
      ) : null}
    </>
  );
});
