import {
  useAgent,
  useRpc,
  useTranslation,
  type PluginAgentPanelProps,
  type PluginButtonContentProps,
  type PluginClientContext,
  type PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { Suspense, lazy, useMemo } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import {
  listSubagentsRpc,
  type SubagentCard,
  type SubagentCheck,
  type SubagentState,
  type SubagentSummary,
} from "../shared/contracts";
import { estimateRequestCost, resolveEffectiveRates, resolvePricingKey, type ModelRates } from "../shared/pricing";
import { duration, tokens, usd } from "./format";
import { messages } from "./messages";
import { usePricing } from "./pricingModel";
import { font, mono, radius, space, tabular, tint, toneColor, type Colors, type Tone } from "./theme";
import { isPageVisible } from "./web";

export const SUBAGENT_PANEL_ID = "subagents";

const LazySubagentsPanel = lazy(() =>
  import("./SubagentsPanel").then((mod) => ({ default: mod.SubagentsPanel })),
);

export type ShownState = SubagentState | "starting";

function useMessages() {
  return useTranslation(messages);
}
export type SubagentTranslate = ReturnType<typeof useMessages>["t"];

export const STATE_TONE: Record<ShownState, Tone> = {
  running: "accent",
  starting: "accent",
  done: "success",
  stopped: "neutral",
  failed: "danger",
  idle: "warning",
};

export const STATE_ICON: Record<ShownState, string> = {
  running: "CircleDot",
  starting: "CircleDashed",
  done: "CircleCheck",
  stopped: "CircleSlash",
  failed: "CircleAlert",
  idle: "Hourglass",
};

/** Which subagent a panel should show when it opens, per agent. */
const requested = new Map<string, string>();
export const EMPTY_OVERRIDES: Readonly<Record<string, ModelRates>> = {};
const EMPTY_SUBAGENTS: readonly SubagentSummary[] = [];

export function takeRequestedSubagent(agentId: string): string | undefined {
  const wanted = requested.get(agentId);
  if (wanted) requested.delete(agentId);
  return wanted;
}

export function useSubagents(agentId: string, enabled = true, fastPoll = false) {
  const list = useRpc(listSubagentsRpc);
  return useQuery({
    queryKey: ["antigravity-accounts", "subagents", agentId],
    queryFn: () => list({ agentId }),
    enabled,
    staleTime: 1000,
    refetchInterval: (query) =>
      isPageVisible() && (fastPoll || query.state.data?.subagents.some((subagent) => subagent.state === "running"))
        ? 3000
        : false,
  });
}

export function since(start: string | null, end: string | null, locale: string): string | null {
  return duration(start, end, locale);
}

function shownState(summary: SubagentSummary | undefined, status: SubagentCard["status"]): ShownState {
  if (summary) return summary.state;
  if (status === "failed") return "failed";
  if (status === "canceled") return "stopped";
  return "starting";
}

function StateLabel({ colors, state, t }: { colors: Colors; state: ShownState; t: SubagentTranslate }) {
  const color = toneColor(colors, STATE_TONE[state]);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
      <Icon name={STATE_ICON[state]} size={13} color={color} />
      <Text numberOfLines={1} style={{ ...font.caption, fontWeight: "500", color }}>
        {t(`subagents.state.${state}`)}
      </Text>
    </View>
  );
}

export function estimateSubagentCost(summary: SubagentSummary, overrides: Readonly<Record<string, ModelRates>>): number | null {
  if (!summary.model) return null;
  const total = summary.inputTokens + summary.cachedTokens + summary.outputTokens;
  if (total <= 0) return null;
  const key = resolvePricingKey(summary.model, summary.model);
  const at = summary.startedAt ? Date.parse(summary.startedAt) : Date.now();
  const rates = resolveEffectiveRates(key, Number.isFinite(at) ? at : Date.now(), overrides);
  if (!rates) return null;
  // Estimate using base rates across accumulated subagent tokens.
  const baseRates: ModelRates = { input: rates.input, cached: rates.cached, output: rates.output };
  return estimateRequestCost(
    { input: summary.inputTokens, cached: summary.cachedTokens, output: summary.outputTokens },
    baseRates,
  );
}

/** "86 steps · 9m · 50K out · ~$0.18" */
export function metaLine(
  summary: SubagentSummary,
  t: SubagentTranslate,
  locale: string,
  overrides: Readonly<Record<string, ModelRates>> = {},
): string {
  const parts = [t("subagents.steps", { count: summary.steps })];
  const end =
    summary.reportedAt && summary.updatedAt
      ? Date.parse(summary.reportedAt) >= Date.parse(summary.updatedAt)
        ? summary.reportedAt
        : summary.updatedAt
      : (summary.reportedAt ?? summary.updatedAt);
  const took = since(summary.startedAt, end, locale);
  if (took) parts.push(took);
  if (summary.outputTokens) parts.push(t("subagents.output", { value: tokens(summary.outputTokens) }));
  const cost = estimateSubagentCost(summary, overrides);
  if (cost !== null) parts.push(`~${usd(cost, locale)}`);
  return parts.join(" · ");
}

export function activityLine(summary: SubagentSummary | undefined, t: SubagentTranslate): string | null {
  if (!summary) return null;
  if (summary.state === "running" && summary.phase === "thinking") return t("subagents.thinking");
  return summary.activity;
}

export function createSubagentViews(client: PluginClientContext) {
  function open(agentId: string, workspaceId: string | null | undefined, subagentId?: string) {
    if (!workspaceId) return;
    if (subagentId) requested.set(agentId, subagentId);
    client.openPanel(SUBAGENT_PANEL_ID, { workspaceId, agentId });
  }

  // ---- Timeline: the row of an `invoke_subagent` call ------------------------------------------

  function SubagentCardRow({ agentId, item, theme }: PluginTimelineItemProps<SubagentCard>) {
    const { colors } = theme;
    const { t, locale } = useTranslation(messages);
    const card = item.data;
    const query = useSubagents(agentId, true, card.status === "running");
    const workspaceId = useAgent(agentId, (agent) => agent.workspaceId);
    const summary = useMemo(() => {
      const subagents = query.data?.subagents;
      if (!subagents?.length) return undefined;
      if (card.id) {
        const byId = subagents.find((subagent) => subagent.id === card.id);
        if (byId) return byId;
      }
      const taskPrefix = card.task.replace(/…$/, "").trim().slice(0, 80);
      return subagents.find((subagent) => {
        if (card.role && subagent.role && subagent.role !== card.role) return false;
        if (card.type && subagent.type && subagent.type !== card.type) return false;
        if (!taskPrefix) return Boolean(card.role && subagent.role === card.role);
        const candidateTask = subagent.task.trim();
        return (
          candidateTask.startsWith(taskPrefix) ||
          (candidateTask.length > 0 && taskPrefix.startsWith(candidateTask.slice(0, 80)))
        );
      });
    }, [query.data?.subagents, card.id, card.role, card.type, card.task]);
    const hasTokens = Boolean(summary?.model && summary.inputTokens + summary.cachedTokens + summary.outputTokens > 0);
    const pricing = usePricing(hasTokens);
    const overrides = pricing.data?.overrides ?? EMPTY_OVERRIDES;
    const state = shownState(summary, card.status);
    const activity = activityLine(summary, t);
    const thinking = summary?.state === "running" && summary.phase === "thinking";
    const resolvedRole = summary?.role ?? card.role ?? null;
    const title = resolvedRole ?? card.type ?? t("subagents.title");
    const targetId = summary?.id || card.id || undefined;
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${title} · ${t(`subagents.state.${state}`)}`}
        onPress={() => open(agentId, workspaceId, targetId)}
        style={(pressState) => ({
          flexDirection: "row",
          gap: space.md,
          padding: space.md,
          borderRadius: radius.lg,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: (pressState as { hovered?: boolean }).hovered || pressState.pressed
            ? tint(colors.foreground, 0.04)
            : colors.surface1,
        })}
      >
        <View
          style={{
            width: 32,
            height: 32,
            borderRadius: radius.md,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: tint(toneColor(colors, STATE_TONE[state]), 0.12),
          }}
        >
          <Icon name="Bot" size={17} color={toneColor(colors, STATE_TONE[state])} />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <Text numberOfLines={1} style={{ ...font.small, fontWeight: "600", color: colors.foreground, flexShrink: 1 }}>
              {title}
            </Text>
            {card.type && resolvedRole ? (
              <Text numberOfLines={1} style={{ ...font.caption, color: colors.foregroundMuted }}>
                {card.type}
              </Text>
            ) : null}
            <View style={{ flex: 1 }} />
            <StateLabel colors={colors} state={state} t={t} />
          </View>
          <Text numberOfLines={2} style={{ ...font.caption, color: colors.foregroundMuted }}>
            {card.task}
          </Text>
          {activity ? (
            <Text
              numberOfLines={1}
              style={
                thinking
                  ? { ...font.caption, color: colors.foregroundMuted, fontStyle: "italic" }
                  : { ...font.caption, color: colors.foreground, fontFamily: mono }
              }
            >
              {activity}
            </Text>
          ) : null}
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, marginTop: 2 }}>
            <Text numberOfLines={1} style={{ ...font.caption, ...tabular, color: colors.foregroundMuted, flex: 1 }}>
              {summary ? metaLine(summary, t, locale, overrides) : ""}
            </Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
              <Text style={{ ...font.caption, fontWeight: "500", color: colors.accent }}>{t("subagents.open")}</Text>
              <Icon name="ChevronRight" size={13} color={colors.accent} />
            </View>
          </View>
        </View>
      </Pressable>
    );
  }

  // ---- Timeline: the row of a `manage_subagents` call ------------------------------------------

  function SubagentCheckRow({ agentId, item, theme }: PluginTimelineItemProps<SubagentCheck>) {
    const { colors } = theme;
    const { t } = useTranslation(messages);
    const workspaceId = useAgent(agentId, (agent) => agent.workspaceId);
    const check = item.data;
    const killed = check.action === "kill" || check.action === "kill_all" || check.action === "swarm_kill";
    const namedOnly = killed || check.action === "swarm_model" || check.action === "swarm_title";
    const title =
      check.action === "kill_all"
        ? check.states.length > 0
          ? t("subagents.check.killAllCount", { count: check.states.length })
          : t("subagents.check.killAll")
        : check.action === "kill"
          ? t("subagents.check.kill", { count: check.states.length })
          : check.action === "list"
            ? t("subagents.check.list")
            : check.action === "swarm_status"
              ? t("subagents.check.swarmStatus")
              : check.action === "swarm_kill"
                ? t("subagents.check.swarmKill")
                : check.action === "swarm_model"
                  ? t("subagents.check.swarmModel")
                  : check.action === "swarm_title"
                    ? t("subagents.check.swarmTitle")
                    : t("subagents.check.other", { action: check.action });
    const counts = new Map<string, number>();
    if (!namedOnly) for (const entry of check.states) counts.set(entry.state, (counts.get(entry.state) ?? 0) + 1);
    const chips = [...counts].map(([state, count]) => {
      const known = (["running", "done", "stopped", "failed", "idle"] as const).find((value) => value === state);
      const label = known ? t(`subagents.state.${known}`) : state;
      return { raw: state, state: known ?? "idle", text: `${count} ${label}` };
    });
    const names = namedOnly
      ? check.states
          .map((entry) => entry.role ?? (entry.id.startsWith("#") ? "" : entry.id.slice(0, 8)))
          .filter(Boolean)
          .join(" · ")
      : "";
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={title}
        onPress={() => open(agentId, workspaceId)}
        style={(pressState) => ({
          flexDirection: "row",
          alignItems: "center",
          // Same icon column and gap as Paseo's own tool rows, with the hover wash bleeding outside.
          gap: 9,
          paddingVertical: space.xs,
          paddingHorizontal: 7,
          marginHorizontal: -6,
          borderRadius: radius.md,
          backgroundColor: (pressState as { hovered?: boolean }).hovered ? tint(colors.foreground, 0.05) : "transparent",
        })}
      >
        <Icon
          name={
            killed
              ? "OctagonX"
              : check.action === "swarm_model"
                ? "Cpu"
                : check.action === "swarm_title"
                  ? "Tag"
                  : "ListChecks"
          }
          size={12}
          color={colors.foregroundMuted}
        />
        <Text numberOfLines={1} style={{ ...font.small, color: colors.foregroundMuted }}>
          {title}
        </Text>
        {names ? (
          <Text numberOfLines={1} style={{ ...font.small, color: colors.foreground, flexShrink: 1 }}>
            {names}
          </Text>
        ) : null}
        {chips.map((chip) => (
          <Text
            key={chip.raw}
            numberOfLines={1}
            style={{ ...font.caption, ...tabular, color: toneColor(colors, STATE_TONE[chip.state as ShownState]) }}
          >
            {chip.text}
          </Text>
        ))}
      </Pressable>
    );
  }

  // ---- Popover anchored to the Subagents composer pill ----------------------------------------

  function SubagentsPopover(props: PluginButtonContentProps) {
    const { theme, layout, close } = props;
    const { colors } = theme;
    const { t, locale } = useTranslation(messages);
    const agentId = props.context === "agent" ? props.agentId : null;
    const workspaceId = props.workspaceId;
    const query = useSubagents(agentId ?? "", Boolean(agentId), true);
    const list = query.data?.subagents ?? EMPTY_SUBAGENTS;
    const hasTokens = useMemo(
      () => list.some((entry) => Boolean(entry.model && entry.inputTokens + entry.cachedTokens + entry.outputTokens > 0)),
      [list],
    );
    const pricing = usePricing(hasTokens);
    const overrides = pricing.data?.overrides ?? EMPTY_OVERRIDES;
    const byId = useMemo(() => new Map(list.map((entry) => [entry.id, entry])), [list]);
    const running = useMemo(() => list.filter((entry) => entry.state === "running").length, [list]);

    const openPanel = (subagentId?: string) => {
      close();
      if (agentId) open(agentId, workspaceId, subagentId);
    };

    return (
      <View style={{ width: layout.compact ? "100%" : 360, gap: space.sm }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: space.sm,
            paddingBottom: space.xs,
            borderBottomWidth: 1,
            borderBottomColor: tint(colors.foreground, 0.08),
          }}
        >
          <Icon name="Bot" size={16} color={running > 0 ? colors.accent : colors.foregroundMuted} />
          <Text style={{ ...font.heading, color: colors.foreground }}>{t("subagents.title")}</Text>
          {list.length > 0 ? (
            <Text style={{ ...font.caption, ...tabular, color: colors.foregroundMuted, flex: 1 }}>
              {running ? t("subagents.summary", { total: list.length, running }) : t("subagents.summaryIdle", { total: list.length })}
            </Text>
          ) : (
            <View style={{ flex: 1 }} />
          )}
          {agentId ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => openPanel()}
              style={(pressState) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 3,
                paddingHorizontal: space.sm,
                paddingVertical: 3,
                borderRadius: radius.sm,
                backgroundColor:
                  (pressState as { hovered?: boolean }).hovered || pressState.pressed
                    ? tint(colors.accent, 0.14)
                    : tint(colors.accent, 0.08),
              })}
            >
              <Text style={{ ...font.caption, fontWeight: "600", color: colors.accent }}>
                {t("subagents.openPanel")}
              </Text>
              <Icon name="ArrowUpRight" size={12} color={colors.accent} />
            </Pressable>
          ) : null}
        </View>

        {query.isLoading && list.length === 0 ? (
          <View style={{ paddingVertical: space.lg, alignItems: "center" }}>
            <Icon name="LoaderCircle" size={18} color={colors.foregroundMuted} />
          </View>
        ) : list.length === 0 ? (
          <Text style={{ ...font.small, color: colors.foregroundMuted, paddingVertical: space.sm }}>
            {t("subagents.empty")}
          </Text>
        ) : (
          <ScrollView style={{ maxHeight: layout.compact ? 360 : 320 }} contentContainerStyle={{ gap: 2 }}>
            {list.map((subagent) => {
              const color = toneColor(colors, STATE_TONE[subagent.state]);
              const activity = activityLine(subagent, t);
              const thinking = subagent.state === "running" && subagent.phase === "thinking";
              const parent = subagent.depth > 1 ? byId.get(subagent.parentId) : undefined;
              const name = subagent.role ?? subagent.type ?? subagent.id.slice(0, 8);
              const meta = metaLine(subagent, t, locale, overrides);
              return (
                <Pressable
                  key={subagent.id}
                  accessibilityRole="button"
                  accessibilityLabel={`${name} · ${t(`subagents.state.${subagent.state}`)}`}
                  onPress={() => openPanel(subagent.id)}
                  style={(pressState) => ({
                    flexDirection: "row",
                    alignItems: "flex-start",
                    gap: space.sm,
                    paddingVertical: space.sm,
                    paddingRight: space.sm,
                    paddingLeft: space.sm + (subagent.depth - 1) * space.md,
                    borderRadius: radius.md,
                    backgroundColor:
                      (pressState as { hovered?: boolean }).hovered || pressState.pressed
                        ? tint(colors.foreground, 0.05)
                        : "transparent",
                  })}
                >
                  <View style={{ paddingTop: 3 }}>
                    <Icon name={STATE_ICON[subagent.state]} size={14} color={color} />
                  </View>
                  <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                      <Text numberOfLines={1} style={{ ...font.small, fontWeight: "600", color: colors.foreground, flexShrink: 1 }}>
                        {name}
                      </Text>
                      {subagent.type && subagent.role ? (
                        <Text numberOfLines={1} style={{ ...font.caption, color: colors.foregroundMuted }}>
                          {subagent.type}
                        </Text>
                      ) : null}
                      <View style={{ flex: 1 }} />
                      <Text numberOfLines={1} style={{ ...font.caption, fontWeight: "500", color }}>
                        {t(`subagents.state.${subagent.state}`)}
                      </Text>
                    </View>
                    {parent ? (
                      <Text numberOfLines={1} style={{ ...font.caption, color: colors.foregroundMuted }}>
                        {t("subagents.nested", { role: parent.role ?? parent.type ?? parent.id.slice(0, 8) })}
                      </Text>
                    ) : null}
                    {activity ? (
                      <Text
                        numberOfLines={1}
                        style={{
                          ...font.caption,
                          color: thinking ? colors.foregroundMuted : colors.foreground,
                          ...(thinking ? { fontStyle: "italic" as const } : { fontFamily: mono }),
                        }}
                      >
                        {activity}
                      </Text>
                    ) : subagent.task ? (
                      <Text numberOfLines={1} style={{ ...font.caption, color: colors.foregroundMuted }}>
                        {subagent.task}
                      </Text>
                    ) : null}
                    <Text numberOfLines={1} style={{ ...font.caption, ...tabular, color: colors.foregroundMuted }}>
                      {meta}
                    </Text>
                  </View>
                  <View style={{ paddingTop: 3 }}>
                    <Icon name="ChevronRight" size={13} color={colors.foregroundMuted} />
                  </View>
                </Pressable>
              );
            })}
          </ScrollView>
        )}
      </View>
    );
  }

  // ---- Lazy Panel -----------------------------------------------------------------------------

  function SubagentsPanelHost(props: PluginAgentPanelProps) {
    return (
      <Suspense fallback={<View style={{ flex: 1, backgroundColor: props.theme.colors.surface0 }} />}>
        <LazySubagentsPanel {...props} client={client} />
      </Suspense>
    );
  }

  return { SubagentCardRow, SubagentCheckRow, SubagentsPanel: SubagentsPanelHost, SubagentsPopover, open };
}
