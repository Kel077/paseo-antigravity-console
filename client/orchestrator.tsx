import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import {
  getOrchestratorRpc,
  setOrchestratorRpc,
  type AccountSummary,
  type ModelFamily,
  type OrchestratorState,
} from "../shared/contracts";
import { displayLabel, joinList } from "./labels";
import type { ConsoleVisualTheme } from "./consoleThemes";
import { errorMessage, messages } from "./messages";
import { font, space, type Colors } from "./theme";
import { Button, Callout, ConsoleSelect, ConsoleSettingsRow, Muted } from "./ui";

const DEFAULT_VALUE = "__default__";
const INHERIT_VALUE = "__inherit__";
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

function options(
  families: readonly ModelFamily[],
  defaultLabel: string,
  inheritLabel?: string,
) {
  return [
    ...(inheritLabel ? [{ value: INHERIT_VALUE, label: inheritLabel }] : []),
    { value: DEFAULT_VALUE, label: defaultLabel },
    ...families.flatMap((family) => family.variants.map((variant) => ({ value: variant.label, label: variant.label }))),
  ];
}

function filterFamiliesForAccount(
  families: readonly ModelFamily[],
  accountId: string,
  accountVariants: readonly string[] | undefined,
): ModelFamily[] {
  if (accountVariants && accountVariants.length > 0) {
    const allowed = new Set(accountVariants);
    return families
      .map((family) => ({
        ...family,
        variants: family.variants.filter((variant) => allowed.has(variant.label)),
      }))
      .filter((family) => family.variants.length > 0);
  }
  const byFamily = families.filter((family) => family.accounts.includes(accountId));
  return byFamily.length ? byFamily : [...families];
}

/** Accounts among `accounts` that cannot run the family of `label`. */
function missingOn(
  label: string | null,
  families: readonly ModelFamily[],
  accounts: readonly AccountSummary[],
  t: (key: "systemName") => string,
): string[] {
  if (!label) return [];
  const family = families.find((entry) => entry.variants.some((variant) => variant.label === label));
  if (!family) return [];
  return accounts
    .filter(
      (account) =>
        account.usable &&
        account.status === "signed-in" &&
        account.supportedModels !== null &&
        !family.accounts.includes(account.id),
    )
    .map((account) => displayLabel(account.label, t, account.kind));
}

/** Planner and executor rows for the console's settings card. */
export const OrchestratorRows = memo(function OrchestratorRows({
  visual,
  modalColors,
  accounts,
  onChange,
}: {
  visual: ConsoleVisualTheme;
  /** The host's colors, for option lists shown in its Modal. */
  modalColors: Colors;
  accounts: readonly AccountSummary[];
  onChange(state: OrchestratorState): void;
}) {
  const colors = visual.colors;
  const { t, locale } = useTranslation(messages);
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
                void cache.invalidateQueries({
                  queryKey: ORCHESTRATOR_QUERY_KEY,
                  predicate: (entry) => entry.queryKey.length > ORCHESTRATOR_QUERY_KEY.length,
                });
                onChange(next);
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
      .then(({ state: next }) => {
        cache.setQueryData(ORCHESTRATOR_QUERY_KEY, next);
        void cache.invalidateQueries({
          queryKey: ORCHESTRATOR_QUERY_KEY,
          predicate: (entry) => entry.queryKey.length > ORCHESTRATOR_QUERY_KEY.length,
        });
        onChange(next);
        toast.show(t("orchestrator.applied.none"), { durationMs: 2500 });
      })
      .catch((reason: unknown) => toast.error(errorMessage(reason)));
  };
  const plannerMissing = missingOn(state.planner, state.planners, accounts, t);
  const executorMissing = missingOn(state.executor, state.executors, accounts, t);
  const presets = resolvePresets(state);

  return (
    <>
      {state.planners.length ? (
        <ConsoleSettingsRow
          visual={visual}
          label={t("orchestrator.settingsPlanner")}
          hint={
            plannerMissing.length
              ? t("orchestrator.missingOn", { accounts: joinList(plannerMissing, locale) })
              : undefined
          }
        >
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
        <ConsoleSettingsRow
          visual={visual}
          label={t("orchestrator.settingsExecutor")}
          hint={
            executorMissing.length
              ? t("orchestrator.missingOn", { accounts: joinList(executorMissing, locale) })
              : undefined
          }
        >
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

/** Modal to configure an optional per-account Orchestrator override for a profile account. */
export function AccountOrchestratorDialog({
  colors,
  account,
  onSaved,
  onClose,
}: {
  colors: Colors;
  account: AccountSummary;
  onSaved(state: OrchestratorState): void;
  onClose(): void;
}) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const cache = useQueryClient();
  const read = useRpc(getOrchestratorRpc);
  const save = useRpc(setOrchestratorRpc);
  const accountQueryKey = useMemo(() => [...ORCHESTRATOR_QUERY_KEY, account.id] as const, [account.id]);
  const query = useQuery({
    queryKey: accountQueryKey,
    queryFn: () => read({ accountId: account.id }),
    staleTime: 60_000,
  });
  const state = query.data;
  const label = displayLabel(account.label, t, account.kind);

  const [mode, setMode] = useState<"inherit" | "custom">(account.orchestratorOverride ? "custom" : "inherit");
  const initialRoleValue = (value: string | null | undefined) =>
    value === undefined ? INHERIT_VALUE : value === null ? DEFAULT_VALUE : value;
  const [planner, setPlanner] = useState<string>(initialRoleValue(account.orchestratorOverride?.planner));
  const [executor, setExecutor] = useState<string>(initialRoleValue(account.orchestratorOverride?.executor));
  const [busy, setBusy] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState("");
  const seededCustomRef = useRef(Boolean(account.orchestratorOverride));

  const accountVariants = state?.accountVariants?.[account.id];
  const plannerList = useMemo(
    () => filterFamiliesForAccount(state?.planners ?? [], account.id, accountVariants),
    [state?.planners, account.id, accountVariants],
  );
  const executorList = useMemo(
    () => filterFamiliesForAccount(state?.executors ?? [], account.id, accountVariants),
    [state?.executors, account.id, accountVariants],
  );

  useEffect(() => {
    if (!state || mode !== "custom") return;
    const hasLabel = (list: readonly ModelFamily[], target: string | null) =>
      Boolean(target && list.some((family) => family.variants.some((variant) => variant.label === target)));
    if (!seededCustomRef.current) {
      seededCustomRef.current = true;
      setPlanner(INHERIT_VALUE);
      setExecutor(INHERIT_VALUE);
      return;
    }
    if (planner !== DEFAULT_VALUE && planner !== INHERIT_VALUE && plannerList.length > 0 && !hasLabel(plannerList, planner)) {
      setPlanner(DEFAULT_VALUE);
    }
    if (executor !== DEFAULT_VALUE && executor !== INHERIT_VALUE && executorList.length > 0 && !hasLabel(executorList, executor)) {
      setExecutor(DEFAULT_VALUE);
    }
  }, [state, mode, plannerList, executorList, planner, executor]);

  const effectivePlanner =
    mode === "inherit"
      ? (state?.planner ?? null)
      : planner === INHERIT_VALUE
        ? (state?.planner ?? null)
        : planner === DEFAULT_VALUE
          ? null
          : planner;
  const effectiveExecutor =
    mode === "inherit"
      ? (state?.executor ?? null)
      : executor === INHERIT_VALUE
        ? (state?.executor ?? null)
        : executor === DEFAULT_VALUE
          ? null
          : executor;

  async function submit() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const bothInherited = mode === "inherit" || (planner === INHERIT_VALUE && executor === INHERIT_VALUE);
      const payload = bothInherited
        ? { accountId: account.id, inheritGlobal: true }
        : {
            accountId: account.id,
            replaceOverride: true,
            ...(planner !== INHERIT_VALUE ? { planner: planner === DEFAULT_VALUE ? null : planner } : {}),
            ...(executor !== INHERIT_VALUE ? { executor: executor === DEFAULT_VALUE ? null : executor } : {}),
          };
      const result = await save(payload);
      cache.setQueryData(accountQueryKey, result.state);
      void cache.invalidateQueries({ queryKey: ORCHESTRATOR_QUERY_KEY, exact: true });
      onSaved(result.state);
      toast.show(t("dialog.overrideSaved", { label }), { variant: "success" });
      onClose();
    } catch (reason) {
      setError(errorMessage(reason));
      setBusy(false);
    }
  }

  return (
    <Modal open title={t("dialog.overrideTitle", { label })} onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <Modal.Content>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
          <Button
            colors={colors}
            size="sm"
            variant={mode === "inherit" ? "primary" : "secondary"}
            label={t("dialog.overrideInherit")}
            disabled={busy}
            onPress={() => setMode("inherit")}
          />
          <Button
            colors={colors}
            size="sm"
            variant={mode === "custom" ? "primary" : "secondary"}
            label={t("dialog.overrideCustom")}
            disabled={busy}
            onPress={() => setMode("custom")}
          />
        </View>

        {mode === "custom" && state ? (
          plannerList.length || executorList.length ? (
            <View style={{ gap: space.sm }}>
              {plannerList.length ? (
                <View style={{ gap: space.xs }}>
                  <Text style={{ ...font.small, fontWeight: "500", color: colors.foreground }}>{t("orchestrator.planner")}</Text>
                  <ConsoleSelect
                    inline
                    colors={colors}
                    modalColors={colors}
                    title={t("orchestrator.planner")}
                    value={planner}
                    options={options(
                      plannerList,
                      t("orchestrator.default"),
                      t("orchestrator.inheritRole", { model: state.planner ?? t("orchestrator.default") }),
                    )}
                    onValueChange={setPlanner}
                    disabled={busy}
                  />
                </View>
              ) : null}
              {executorList.length ? (
                <View style={{ gap: space.xs }}>
                  <Text style={{ ...font.small, fontWeight: "500", color: colors.foreground }}>{t("orchestrator.executor")}</Text>
                  <ConsoleSelect
                    inline
                    colors={colors}
                    modalColors={colors}
                    title={t("orchestrator.executor")}
                    value={executor}
                    options={options(
                      executorList,
                      t("orchestrator.default"),
                      t("orchestrator.inheritRole", { model: state.executor ?? t("orchestrator.default") }),
                    )}
                    onValueChange={setExecutor}
                    disabled={busy}
                  />
                </View>
              ) : null}
            </View>
          ) : (
            <Callout
              colors={colors}
              tone="warning"
              icon="TriangleAlert"
              title={state.error ?? t("orchestrator.slashNoMatch")}
              action={
                <Button
                  colors={colors}
                  size="sm"
                  icon="RefreshCw"
                  label={t("retry")}
                  loading={retrying}
                  disabled={busy}
                  onPress={() => {
                    setRetrying(true);
                    void read({ refresh: true, accountId: account.id })
                      .then((next) => {
                        cache.setQueryData(accountQueryKey, next);
                        void cache.invalidateQueries({ queryKey: ORCHESTRATOR_QUERY_KEY, exact: true });
                        onSaved(next);
                      })
                      .catch((reason: unknown) => setError(errorMessage(reason)))
                      .finally(() => setRetrying(false));
                  }}
                />
              }
            />
          )
        ) : mode === "custom" && query.isLoading ? (
          <Muted colors={colors}>{t("loading")}</Muted>
        ) : mode === "custom" && query.error ? (
          <Callout colors={colors} tone="danger" icon="CircleAlert" title={errorMessage(query.error)} />
        ) : null}

        {state ? (
          <Callout
            colors={colors}
            tone="neutral"
            icon="Workflow"
            title={t("orchestrator.effectivePreview", {
              scope:
                mode === "inherit" || (planner === INHERIT_VALUE && executor === INHERIT_VALUE)
                  ? t("dialog.overrideInherit")
                  : t("dialog.overrideCustom"),
            })}
          >
            <Text style={{ ...font.caption, color: colors.foregroundMuted }}>
              {t("orchestrator.slashCurrent", {
                planner: effectivePlanner ?? t("orchestrator.default"),
                executor: effectiveExecutor ?? t("orchestrator.default"),
              })}
            </Text>
          </Callout>
        ) : null}

        {error ? <Callout colors={colors} tone="danger" icon="CircleAlert" title={error} /> : null}

        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
          <Button colors={colors} variant="ghost" label={t("dialog.cancel")} disabled={busy} onPress={onClose} />
          <Button colors={colors} variant="primary" label={t("dialog.save")} loading={busy} onPress={() => void submit()} />
        </View>
      </Modal.Content>
    </Modal>
  );
}
