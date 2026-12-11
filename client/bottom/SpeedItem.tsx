import {
  useAgent,
  useComposer,
  useRpc,
  useTranslation,
  type PluginComposerItemProps,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import {
  AGENT_ID_METADATA_KEY,
  SYSTEM_ACCOUNT_ID,
  accountIdFromMetadata,
  agentTelemetryRpc,
  isAntigravityProvider,
} from "../../shared/contracts";
import { resolveConsoleTheme } from "../consoleThemes";
import { contextStore } from "../context";
import { integer, percent, relative, tokens, upper, usd } from "../format";
import { displayLabel, shortPlan } from "../labels";
import { antigravityBrandMark } from "../logo";
import { errorMessage, messages } from "../messages";
import { font, radius, space, tabular, tint, toneColor } from "../theme";
import { Badge, Callout } from "../ui";
import { useAccounts } from "../useAccounts";
import { BottomPopover } from "./BottomPopover";
import { useObservation } from "./ObservationContext";
import { SpeedChart } from "./SpeedChart";
import { usePopoverOpen } from "./popoverState";
import { closePopover } from "./popoverState";
import {
  classifyCacheStatus,
  formatDurationCompact,
  formatLatencySeconds,
  speedVsAverage,
} from "./speedLogic";

const BRAND_MARK = { svg: antigravityBrandMark };

function StatTile({
  colors,
  label,
  value,
  unit,
}: {
  colors: PluginComposerItemProps["theme"]["colors"];
  label: string;
  value: string;
  unit?: string;
}) {
  return (
    <View
      style={{
        flex: 1,
        minWidth: 0,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: radius.md,
        paddingHorizontal: 10,
        paddingVertical: 8,
        gap: 2,
      }}
    >
      <Text numberOfLines={1} style={{ ...font.overline, color: colors.foregroundMuted }}>
        {label}
      </Text>
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "baseline",
          columnGap: 3,
          rowGap: 0,
        }}
      >
        <Text
          style={{
            fontSize: 16,
            lineHeight: 20,
            fontWeight: "600",
            flexShrink: 0,
            ...tabular,
            color: colors.foreground,
          }}
        >
          {value}
        </Text>
        {unit ? (
          <Text
            style={{
              fontSize: 11,
              lineHeight: 14,
              flexShrink: 1,
              color: colors.foregroundMuted,
            }}
          >
            {unit}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

function MetricRow({
  colors,
  label,
  share,
  value,
  dotColor,
  badge,
  allowLabelWrap = false,
}: {
  colors: PluginComposerItemProps["theme"]["colors"];
  label: string;
  share?: string | null;
  value: string;
  dotColor?: string;
  badge?: string | null;
  allowLabelWrap?: boolean;
}) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <View
        style={
          allowLabelWrap
            ? { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 }
            : { flexShrink: 0, flexDirection: "row", alignItems: "center", gap: 6 }
        }
      >
        {dotColor ? (
          <View style={{ width: 8, height: 8, borderRadius: 2, flexShrink: 0, backgroundColor: dotColor }} />
        ) : null}
        <Text
          style={
            allowLabelWrap
              ? { ...font.small, color: colors.foreground, flexShrink: 1 }
              : { ...font.small, color: colors.foreground, flexShrink: 0 }
          }
        >
          {label}
        </Text>
        {badge ? (
          <View
            style={{
              paddingHorizontal: 6,
              paddingVertical: 1,
              borderRadius: radius.sm,
              flexShrink: 0,
              backgroundColor: tint(colors.foreground, 0.07),
            }}
          >
            <Text style={{ fontSize: 11, lineHeight: 14, fontWeight: "600", color: colors.foregroundMuted }}>
              {badge}
            </Text>
          </View>
        ) : null}
      </View>
      {share ? (
        <Text
          style={
            allowLabelWrap
              ? { ...font.caption, ...tabular, color: colors.foregroundMuted, flexShrink: 0 }
              : {
                  ...font.caption,
                  ...tabular,
                  color: colors.foregroundMuted,
                  flex: 1,
                  minWidth: 0,
                  flexShrink: 1,
                  textAlign: "right",
                }
          }
        >
          {share}
        </Text>
      ) : allowLabelWrap ? null : (
        <View style={{ flex: 1 }} />
      )}
      <Text
        style={{
          ...font.small,
          ...tabular,
          fontWeight: "500",
          color: colors.foreground,
          minWidth: 52,
          flexShrink: 0,
          textAlign: "right",
        }}
      >
        {value}
      </Text>
    </View>
  );
}

export function AgentSpeedItem({ theme, layout }: PluginComposerItemProps) {
  const { colors } = theme;
  const composer = useComposer();
  const { data } = useAccounts();
  const { t, locale } = useTranslation(messages);
  const observation = useObservation();
  const rawAgentId = composer.agent.metadata[AGENT_ID_METADATA_KEY];
  const agentId = typeof rawAgentId === "string" && rawAgentId.length > 0 ? rawAgentId : null;
  const agentStatus = useAgent(agentId ?? "", (agent) => agent.status);
  useSyncExternalStore(contextStore.subscribe, contextStore.snapshot);
  const popoverKey = agentId ? `speed:${agentId}` : "speed:none";
  const open = usePopoverOpen(popoverKey);
  const [moreExpanded, setMoreExpanded] = useState(false);
  const [now, setNow] = useState(Date.now);
  const fetchTelemetry = useRpc(agentTelemetryRpc);
  const telemetryQuery = useQuery({
    queryKey: ["antigravity-accounts", "telemetry", agentId],
    queryFn: () => (agentId ? fetchTelemetry({ agentId }) : Promise.resolve(null)),
    enabled: open && Boolean(agentId),
    refetchInterval: open ? 5000 : false,
  });

  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(timer);
  }, [open]);

  if (composer.context !== "agent" || !isAntigravityProvider(composer.agent.provider) || !agentId) {
    return null;
  }
  const usage = contextStore.get(agentId);
  const lastCall = usage?.lastCall ?? null;
  if (!data || data.hiddenUi.speed || !lastCall || lastCall.tps === null) {
    return null;
  }

  const running = agentStatus === "running";
  const telemetry = telemetryQuery.data ?? null;
  const recent = telemetry?.recent ?? [];
  const latestSample = recent[recent.length - 1] ?? null;
  const heroTps = lastCall.tps;
  const avgTps = telemetry?.averages.tps ?? null;
  const delta = speedVsAverage(heroTps, avgTps);
  const session = telemetry?.session ?? usage?.session ?? null;

  const currentAccountId = accountIdFromMetadata(composer.agent.metadata);
  const currentAccount = data.accounts.find((account) => account.id === currentAccountId);
  const accountDisplay = currentAccount
    ? displayLabel(currentAccount.label, t, currentAccount.kind)
    : currentAccountId === SYSTEM_ACCOUNT_ID
      ? t("systemName")
      : currentAccountId;
  const accountPlan = currentAccount ? shortPlan(currentAccount.plan, accountDisplay) : null;
  const accountMeta = accountPlan ? `${accountDisplay} · ${accountPlan}` : accountDisplay;

  const sessionPrompt = session ? session.input + session.cached : 0;
  const sessionTotalTokens = session ? sessionPrompt + session.output : 0;
  const sessionCacheHit =
    telemetry?.averages.cacheHit ??
    (session && sessionPrompt > 0 ? session.cached / sessionPrompt : null);

  const cacheStatus = classifyCacheStatus(lastCall.endAt, now);
  const cacheTierLabel =
    cacheStatus.tier === "warm"
      ? t("bottom.speed.cacheWarm")
      : cacheStatus.tier === "cooling"
        ? t("bottom.speed.cacheCooling")
        : t("bottom.speed.cacheStale");

  const palette = resolveConsoleTheme("host", colors).seriesPalette;
  const updatedAt = telemetry?.updatedAt ?? usage?.updatedAt ?? null;
  const chartAvgTps = telemetry?.averages.recentTps ?? telemetry?.averages.tps ?? null;
  const chartSummaryParts: string[] = [];
  if (chartAvgTps !== null) {
    chartSummaryParts.push(t("bottom.speed.chartAvg", { value: chartAvgTps.toFixed(1) }));
  }
  if (telemetry?.averages.cacheHit !== null && telemetry?.averages.cacheHit !== undefined) {
    chartSummaryParts.push(
      t("bottom.speed.chartCache", { pct: percent(telemetry.averages.cacheHit, locale) }),
    );
  }

  const thinkingTokens = session ? session.thinking : 0;
  const responseTokens = session ? Math.max(0, session.output - session.thinking) : 0;
  const thinkingRatio = session && session.output > 0 ? thinkingTokens / session.output : 0;
  const responseRatio = session && session.output > 0 ? 1 - thinkingRatio : 0;

  const modelSeconds = telemetry?.time.modelSeconds ?? null;
  const toolSeconds = telemetry?.time.toolSeconds ?? null;
  const totalTimeSeconds =
    modelSeconds !== null && toolSeconds !== null ? modelSeconds + toolSeconds : null;
  const modelTimeRatio =
    totalTimeSeconds && totalTimeSeconds > 0 && modelSeconds !== null
      ? modelSeconds / totalTimeSeconds
      : null;
  const toolTimeRatio =
    totalTimeSeconds && totalTimeSeconds > 0 && toolSeconds !== null
      ? toolSeconds / totalTimeSeconds
      : null;

  return (
    <BottomPopover
      popoverKey={popoverKey}
      theme={theme}
      layout={layout}
      preferredWidth={356}
      accessibilityLabel={t("bottom.speed.title")}
      closeLabel={t("dialog.close")}
      trigger={() => (
        <>
          {running ? (
            <View
              style={{
                width: 6,
                height: 6,
                borderRadius: 3,
                backgroundColor: colors.accent,
              }}
            />
          ) : null}
          <Icon name="Activity" size={14} color={colors.accent} />
          <Text
            numberOfLines={1}
            style={{
              ...font.small,
              ...tabular,
              fontWeight: "500",
              color: colors.foreground,
            }}
          >
            {String(Math.round(heroTps))}
          </Text>
          <Text numberOfLines={1} style={{ ...font.small, color: colors.foregroundMuted }}>
            tok/s
          </Text>
        </>
      )}
      header={
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: space.sm,
            paddingHorizontal: 14,
            paddingTop: 12,
            paddingBottom: 10,
            borderBottomWidth: 1,
            borderBottomColor: colors.border,
          }}
        >
          <Icon icon={BRAND_MARK} size={18} color={colors.foreground} />
          <Text style={{ ...font.heading, color: colors.foreground, flexShrink: 0 }}>
            {t("bottom.speed.title")}
          </Text>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flex: 1, minWidth: 0 }}>
            {running ? (
              <View
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: 3,
                  backgroundColor: colors.accent,
                }}
              />
            ) : null}
            <Text numberOfLines={1} style={{ ...font.caption, color: colors.foregroundMuted }}>
              {running ? t("bottom.speed.generating") : t("bottom.speed.idle")}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              closePopover(popoverKey);
              observation?.openAccountsScreen();
            }}
            style={(state) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 3,
              flexShrink: 0,
              paddingHorizontal: 9,
              paddingVertical: 4,
              borderRadius: radius.md,
              backgroundColor:
                state.pressed || (state as { hovered?: boolean }).hovered
                  ? tint(colors.foreground, 0.1)
                  : tint(colors.foreground, 0.06),
            })}
          >
            <Text style={{ ...font.caption, fontWeight: "600", color: colors.foreground }}>
              {t("sidebar.openConsole")}
            </Text>
            <Icon name="ArrowUpRight" size={12} color={colors.foregroundMuted} />
          </Pressable>
        </View>
      }
      footer={
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: space.sm,
            paddingHorizontal: 14,
            paddingVertical: 10,
            borderTopWidth: 1,
            borderTopColor: colors.border,
            backgroundColor: tint(colors.foreground, 0.025),
          }}
        >
          <Text
            numberOfLines={2}
            style={{ ...font.caption, color: colors.foregroundMuted, flex: 1, minWidth: 0 }}
          >
            {updatedAt
              ? `${t("bottom.speed.footerNote")} · ${relative(updatedAt, now, locale)}`
              : t("bottom.speed.footerNote")}
          </Text>
          <Pressable
            accessibilityRole="button"
            style={{ flexShrink: 0 }}
            onPress={() => {
              closePopover(popoverKey);
              observation?.openAccountsScreen();
            }}
          >
            <Text numberOfLines={1} style={{ ...font.caption, fontWeight: "600", color: colors.accent }}>
              {t("bottom.conversationBill")}
            </Text>
          </Pressable>
        </View>
      }
    >
      {/* Latest call hero */}
      <View style={{ gap: 4 }}>
        <Text style={{ ...font.overline, color: colors.foregroundMuted }}>
          {upper(t("bottom.speed.latestCall"), locale)}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6 }}>
          <Text
            style={{
              fontSize: 28,
              lineHeight: 32,
              fontWeight: "600",
              ...tabular,
              color: colors.foreground,
            }}
          >
            {heroTps.toFixed(1)}
          </Text>
          <Text style={{ ...font.body, color: colors.foregroundMuted }}>tok/s</Text>
          <View style={{ flex: 1 }} />
          {delta ? (
            <Text
              style={{
                ...font.small,
                ...tabular,
                fontWeight: "600",
                color: toneColor(colors, delta.tone),
              }}
            >
              {delta.direction === "above"
                ? t("bottom.speed.aboveAvg", { pct: delta.pct })
                : delta.direction === "below"
                  ? t("bottom.speed.belowAvg", { pct: delta.pct })
                  : t("bottom.speed.atAvg")}
            </Text>
          ) : null}
        </View>
        {latestSample ? (
          <Text style={{ ...font.caption, ...tabular, color: colors.foregroundMuted }}>
            {t("bottom.speed.latestBreakdown", {
              output: integer(latestSample.output, locale),
              ttft: formatLatencySeconds(latestSample.firstTokenSeconds, locale),
              stream: formatLatencySeconds(latestSample.generationSeconds, locale),
            })}
          </Text>
        ) : null}
      </View>

      {telemetryQuery.error ? (
        <Callout
          colors={colors}
          tone="danger"
          icon="CircleAlert"
          title={errorMessage(telemetryQuery.error)}
        />
      ) : null}

      {telemetryQuery.isLoading && !telemetry ? (
        <View style={{ paddingVertical: space.md, alignItems: "center" }}>
          <ActivityIndicator size="small" color={colors.accent} />
        </View>
      ) : null}

      {telemetry && recent.length > 0 ? (
        <SpeedChart
          colors={colors}
          samples={recent}
          title={upper(t("bottom.speed.recentTitle"), locale)}
          summary={chartSummaryParts.length > 0 ? chartSummaryParts.join(" · ") : null}
          speedLegend={t("bottom.speed.legendSpeed")}
          cacheLegend={t("bottom.speed.legendCache")}
        />
      ) : null}

      {telemetry ? (
        <View style={{ flexDirection: "row", gap: space.sm }}>
          <StatTile
            colors={colors}
            label={upper(t("bottom.speed.tileAvg"), locale)}
            value={telemetry.averages.tps !== null ? telemetry.averages.tps.toFixed(1) : "—"}
            unit={telemetry.averages.tps !== null ? "tok/s" : undefined}
          />
          <StatTile
            colors={colors}
            label={upper(t("bottom.speed.tilePeak"), locale)}
            value={telemetry.averages.peakTps !== null ? telemetry.averages.peakTps.toFixed(1) : "—"}
            unit={telemetry.averages.peakTps !== null ? "tok/s" : undefined}
          />
          <StatTile
            colors={colors}
            label={upper(t("bottom.speed.tileTtft"), locale)}
            value={
              telemetry.averages.firstTokenSeconds !== null
                ? telemetry.averages.firstTokenSeconds.toFixed(1)
                : "—"
            }
            unit={telemetry.averages.firstTokenSeconds !== null ? t("bottom.speed.ttftUnit") : undefined}
          />
        </View>
      ) : null}

      {session ? (
        <View
          style={{
            gap: space.sm,
            paddingTop: space.md,
            borderTopWidth: 1,
            borderTopColor: colors.border,
          }}
        >
          <Text style={{ ...font.overline, color: colors.foregroundMuted }}>
            {upper(t("bottom.speed.sessionTitle"), locale)}
          </Text>
          <MetricRow
            colors={colors}
            label={t("bottom.speed.modelCalls")}
            value={t("bottom.speed.callsCount", { count: session.requests })}
          />
          <MetricRow
            colors={colors}
            label={t("bottom.speed.tokensLabel")}
            share={
              sessionCacheHit !== null
                ? t("bottom.speed.cachePct", { pct: percent(sessionCacheHit, locale) })
                : null
            }
            value={tokens(sessionTotalTokens)}
          />
          <MetricRow
            colors={colors}
            label={t("bottom.speed.estCost")}
            share={accountMeta}
            value={session.pricedRequests > 0 ? usd(session.cost, locale) : "—"}
          />
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Text style={{ ...font.small, color: colors.foreground, flexShrink: 0 }}>
              {t("bottom.speed.cacheStatus")}
            </Text>
            <Text
              style={{
                ...font.caption,
                ...tabular,
                color: colors.foregroundMuted,
                flex: 1,
                minWidth: 0,
                flexShrink: 1,
                textAlign: "right",
              }}
            >
              {t("bottom.speed.cacheAgeEst", {
                time: formatDurationCompact(cacheStatus.ageSeconds, locale),
              })}
            </Text>
            <View style={{ flexShrink: 0 }}>
              <Badge colors={colors} tone={cacheStatus.tone} label={cacheTierLabel} />
            </View>
          </View>
        </View>
      ) : null}

      {telemetry ? (
        <View style={{ gap: space.sm }}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: moreExpanded }}
            onPress={() => setMoreExpanded((prev) => !prev)}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingTop: space.md,
              borderTopWidth: 1,
              borderTopColor: colors.border,
            }}
          >
            <Icon
              name={moreExpanded ? "ChevronDown" : "ChevronRight"}
              size={14}
              color={colors.foregroundMuted}
            />
            <Text style={{ ...font.small, fontWeight: "600", color: colors.foreground, flex: 1 }}>
              {t("bottom.speed.moreStats")}
            </Text>
            <Text style={{ ...font.caption, color: colors.foregroundMuted }}>
              {moreExpanded ? t("subagents.less") : t("subagents.more")}
            </Text>
          </Pressable>

          {moreExpanded ? (
            <View style={{ gap: 10 }}>
              {/* Token breakdown */}
              <View
                style={{
                  borderWidth: 1,
                  borderColor: colors.border,
                  borderRadius: radius.lg,
                  paddingHorizontal: 12,
                  paddingVertical: 10,
                  backgroundColor: tint(colors.foreground, 0.025),
                  gap: 7,
                }}
              >
                <Text style={{ ...font.overline, color: colors.foregroundMuted }}>
                  {upper(t("bottom.speed.tokenComposition"), locale)}
                </Text>
                <MetricRow
                  colors={colors}
                  label={t("context.input")}
                  value={tokens(telemetry.session.input)}
                />
                <MetricRow
                  colors={colors}
                  label={t("context.cached")}
                  share={
                    sessionCacheHit !== null
                      ? t("bottom.speed.cacheHitPct", { pct: percent(sessionCacheHit, locale) })
                      : null
                  }
                  value={tokens(telemetry.session.cached)}
                />
                <MetricRow
                  colors={colors}
                  label={t("context.output")}
                  share={
                    telemetry.session.output > 0
                      ? t("bottom.speed.outputSplit", {
                          thinking: tokens(thinkingTokens),
                          response: tokens(responseTokens),
                        })
                      : null
                  }
                  value={tokens(telemetry.session.output)}
                />
                {telemetry.session.output > 0 ? (
                  <>
                    <View
                      style={{
                        height: 6,
                        borderRadius: 3,
                        backgroundColor: tint(colors.foreground, 0.08),
                        overflow: "hidden",
                        flexDirection: "row",
                      }}
                    >
                      <View
                        style={{
                          width: `${thinkingRatio * 100}%`,
                          height: "100%",
                          backgroundColor: palette[3] ?? colors.statusWarning,
                        }}
                      />
                      <View
                        style={{
                          width: `${responseRatio * 100}%`,
                          height: "100%",
                          backgroundColor: colors.accent,
                        }}
                      />
                    </View>
                    <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                        <View
                          style={{
                            width: 7,
                            height: 7,
                            borderRadius: 2,
                            backgroundColor: palette[3] ?? colors.statusWarning,
                          }}
                        />
                        <Text style={{ ...font.caption, ...tabular, color: colors.foregroundMuted }}>
                          {t("bottom.speed.thinkingShare", {
                            pct: percent(thinkingRatio, locale),
                          })}
                        </Text>
                      </View>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                        <View
                          style={{
                            width: 7,
                            height: 7,
                            borderRadius: 2,
                            backgroundColor: colors.accent,
                          }}
                        />
                        <Text style={{ ...font.caption, ...tabular, color: colors.foregroundMuted }}>
                          {t("bottom.speed.responseShare", {
                            pct: percent(responseRatio, locale),
                          })}
                        </Text>
                      </View>
                    </View>
                  </>
                ) : null}
              </View>

              {/* Calls */}
              <View
                style={{
                  borderWidth: 1,
                  borderColor: colors.border,
                  borderRadius: radius.lg,
                  paddingHorizontal: 12,
                  paddingVertical: 10,
                  backgroundColor: tint(colors.foreground, 0.025),
                  gap: 7,
                }}
              >
                <Text style={{ ...font.overline, color: colors.foregroundMuted }}>
                  {upper(t("bottom.speed.callsTitle"), locale)}
                </Text>
                <MetricRow
                  colors={colors}
                  label={t("stats.requests")}
                  share={
                    telemetry.session.errors > 0 || telemetry.session.retries > 0
                      ? t("bottom.speed.errorsAndRetries", {
                          errors: integer(telemetry.session.errors, locale),
                          retries: integer(telemetry.session.retries, locale),
                        })
                      : null
                  }
                  value={integer(telemetry.session.requests, locale)}
                />
                <MetricRow
                  colors={colors}
                  label={t("bottom.speed.toolSteps")}
                  value={integer(telemetry.time.toolSteps, locale)}
                />
                <MetricRow
                  colors={colors}
                  label={t("bottom.speed.compactions")}
                  share={
                    telemetry.compactions.lastAfterRequests !== null
                      ? t("bottom.context.afterCalls", {
                          count: telemetry.compactions.lastAfterRequests,
                        })
                      : null
                  }
                  value={t("bottom.speed.callsCount", {
                    count: telemetry.compactions.count,
                  })}
                />
              </View>

              {/* By model */}
              {telemetry.byModel.length > 0 ||
              (telemetry.subagents !== null && telemetry.subagents.conversations > 0) ? (
                <View
                  style={{
                    borderWidth: 1,
                    borderColor: colors.border,
                    borderRadius: radius.lg,
                    paddingHorizontal: 12,
                    paddingVertical: 10,
                    backgroundColor: tint(colors.foreground, 0.025),
                    gap: 7,
                  }}
                >
                  <Text style={{ ...font.overline, color: colors.foregroundMuted }}>
                    {upper(t("stats.models"), locale)}
                  </Text>
                  {telemetry.byModel.map((item, index) => (
                    <MetricRow
                      key={`${item.model ?? "unknown"}:${item.label}`}
                      colors={colors}
                      allowLabelWrap
                      dotColor={palette[index % palette.length]}
                      label={item.label}
                      share={t("bottom.speed.callsCount", {
                        count: item.requests,
                      })}
                      value={item.pricedRequests > 0 ? usd(item.cost, locale) : tokens(item.tokens)}
                    />
                  ))}
                  {telemetry.subagents !== null && telemetry.subagents.conversations > 0 ? (
                    <MetricRow
                      colors={colors}
                      allowLabelWrap
                      dotColor={palette[telemetry.byModel.length % palette.length]}
                      label={t("bottom.speed.subagentsRow", {
                        count: telemetry.subagents.conversations,
                      })}
                      share={t("bottom.speed.callsCount", {
                        count: telemetry.subagents.requests,
                      })}
                      value={
                        telemetry.subagents.pricedRequests > 0
                          ? usd(telemetry.subagents.cost, locale)
                          : tokens(telemetry.subagents.tokens)
                      }
                    />
                  ) : null}
                </View>
              ) : null}

              {/* Time */}
              <View
                style={{
                  borderWidth: 1,
                  borderColor: colors.border,
                  borderRadius: radius.lg,
                  paddingHorizontal: 12,
                  paddingVertical: 10,
                  backgroundColor: tint(colors.foreground, 0.025),
                  gap: 7,
                }}
              >
                <Text style={{ ...font.overline, color: colors.foregroundMuted }}>
                  {upper(t("bottom.speed.timeTitle"), locale)}
                </Text>
                <MetricRow
                  colors={colors}
                  label={t("bottom.speed.timeModel")}
                  share={modelTimeRatio !== null ? percent(modelTimeRatio, locale) : null}
                  value={formatDurationCompact(telemetry.time.modelSeconds, locale)}
                />
                {toolSeconds !== null ? (
                  <>
                    <MetricRow
                      colors={colors}
                      label={t("bottom.speed.timeToolsEst")}
                      share={toolTimeRatio !== null ? percent(toolTimeRatio, locale) : null}
                      value={formatDurationCompact(toolSeconds, locale)}
                    />
                    {modelTimeRatio !== null && toolTimeRatio !== null ? (
                      <View
                        style={{
                          height: 6,
                          borderRadius: 3,
                          backgroundColor: tint(colors.foreground, 0.08),
                          overflow: "hidden",
                          flexDirection: "row",
                        }}
                      >
                        <View
                          style={{
                            width: `${modelTimeRatio * 100}%`,
                            height: "100%",
                            backgroundColor: colors.accent,
                          }}
                        />
                        <View
                          style={{
                            width: `${toolTimeRatio * 100}%`,
                            height: "100%",
                            backgroundColor: tint(colors.foreground, 0.22),
                          }}
                        />
                      </View>
                    ) : null}
                  </>
                ) : null}
              </View>
            </View>
          ) : null}
        </View>
      ) : null}
    </BottomPopover>
  );
}
