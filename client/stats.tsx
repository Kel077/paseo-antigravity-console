import { useRpc, useTranslation, type PluginTranslations } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { memo, useCallback, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import {
  UNATTRIBUTED_ACCOUNT_ID,
  conversationUsageDetailRpc,
  usageStatsRpc,
  type AccountSummary,
  type ConversationRequestRow,
  type StatsRange,
  type StatsScope,
  type TopConversation,
  type UsageStats,
  type UsageTotals,
  type WeeklyPoolEstimate,
} from "../shared/contracts";
import type { ConsoleVisualTheme } from "./consoleThemes";
import { approxUsd, buildConversationCsv, clockTime, dayKeyLabel, dayLabel, hourInTimeZone, integer, percent, quotaDateTime, tokens, usd, usdFixed, usdShort } from "./format";
import { ActivityCalendar } from "./heatmap";
import { insightsMessages } from "./insightsMessages";
import { shouldOpenFocusConversation } from "./insights/focusConversation";
import { modelHealth, type ModelHealth, type ModelHealthState } from "./insights/modelHealth";
import { requestFlagDescriptors, requestFlagText, requestFlagTone, type InsightsTranslate } from "./insights/requestFlags";
import { requestCacheHit, requestTps, speedTps } from "./insights/requestRows";
import { errorMessage, messages } from "./messages";
import { PricingDialog } from "./pricing";
import { canShowUsagePeriod, initialAccountFilter, signedInDefaultProfileEmail, updateAccountFilter } from "./statsFilters";
import { font, radius, remainingTone, space, tabular, tint, type Colors, type Tone } from "./theme";
import { Badge, Button, Callout, ConsoleBar, ConsoleCard, ConsoleSectionHeader, consoleShadow, Divider, Muted } from "./ui";

type PressState = { pressed: boolean; hovered?: boolean };
type ChartMetric = "tokens" | "cost" | "requests" | "tps" | "cache" | "firstToken";
type Resource = typeof messages extends PluginTranslations<infer R> ? R : never;
type Translate = ReturnType<typeof useTranslation<Resource>>["t"];

/** The figures the tiles show, in tile order; each tile selects its own series for the chart. */
const METRICS: readonly ChartMetric[] = ["tokens", "cost", "requests", "tps", "cache", "firstToken"];

const METRIC_LABEL = {
  tokens: "stats.tokens",
  cost: "stats.estimatedCost",
  requests: "stats.requests",
  tps: "stats.speed",
  cache: "stats.cache",
  firstToken: "stats.firstToken",
} as const;

/** A plain legend swatch for one series. */
function SeriesDot({ color, size = 8 }: { color: string; size?: number }) {
  return <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: color }} />;
}

function derive(totals: UsageTotals) {
  const prompt = totals.input + totals.cached;
  return {
    requests: totals.requests,
    cost: totals.pricedRequests > 0 ? totals.cost : null,
    costPerRequest: totals.pricedRequests > 0 ? totals.cost / totals.pricedRequests : null,
    prompt,
    totalTokens: prompt + totals.output,
    // Speed is output over first-token plus streaming time; see speedTps and shared/contracts.ts.
    tps: speedTps(totals.output, totals.firstTokenSeconds, totals.generationSeconds, totals.compactionOutput),
    cacheRate: prompt > 0 ? totals.cached / prompt : null,
    firstToken: totals.timedRequests > 0 ? totals.firstTokenSeconds / totals.timedRequests : null,
    context: totals.requests > 0 ? prompt / totals.requests : null,
    output: totals.requests > 0 ? totals.output / totals.requests : null,
  };
}

function sumTotals(list: readonly UsageTotals[]): UsageTotals {
  const sum: UsageTotals = {
    requests: 0,
    input: 0,
    cached: 0,
    output: 0,
    generationSeconds: 0,
    firstTokenSeconds: 0,
    cost: 0,
    pricedRequests: 0,
    thinking: 0,
    timedRequests: 0,
    compactions: 0,
    compactionOutput: 0,
    errors: 0,
    retries: 0,
  };
  for (const item of list) {
    sum.requests += item.requests;
    sum.input += item.input;
    sum.cached += item.cached;
    sum.output += item.output;
    sum.generationSeconds += item.generationSeconds;
    sum.firstTokenSeconds += item.firstTokenSeconds;
    sum.cost += item.cost;
    sum.pricedRequests += item.pricedRequests;
    sum.thinking += item.thinking;
    sum.timedRequests += item.timedRequests;
    sum.compactions += item.compactions;
    sum.compactionOutput += item.compactionOutput;
    sum.errors += item.errors;
    sum.retries += item.retries;
  }
  return sum;
}

function secondsLabel(value: number | null): string {
  if (value === null) return "—";
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} s`;
}

/** One decimal everywhere, so a column of latencies lines up on the point. */
function secondsFixed(value: number | null): string {
  return value === null ? "—" : `${value.toFixed(1)} s`;
}

function tpsLabel(value: number | null): string {
  return value === null ? "—" : String(Math.round(value));
}

/** The smallest clean step at or above `value`; halves stay round. */
function niceCeiling(value: number, allowFraction = false): number {
  if (value <= 0) return allowFraction ? 1 : 2;
  if (allowFraction && value < 0.01) {
    const exp = Math.floor(Math.log10(value));
    const base = 10 ** exp;
    for (const step of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) {
      if (step * base >= value) return step * base;
    }
    return 10 * base;
  }
  if (!allowFraction && value <= 2) return 2;
  const exponent = Math.floor(Math.log10(value));
  const base = 10 ** exponent;
  for (const step of [1, 1.2, 1.6, 2, 2.4, 3, 4, 5, 6, 8, 10]) {
    const candidate = step * base;
    if (candidate >= value && (allowFraction || Number.isInteger(candidate / 2))) return candidate;
  }
  return 10 * base;
}

function metricValue(bin: UsageTotals, metric: ChartMetric): number {
  const figures = derive(bin);
  switch (metric) {
    case "requests":
      return bin.requests;
    case "cost":
      return bin.cost;
    case "tokens":
      return figures.totalTokens;
    case "tps":
      return figures.tps ?? 0;
    case "cache":
      return figures.cacheRate ?? 0;
    case "firstToken":
      return figures.firstToken ?? 0;
  }
}

function formatAxisTick(value: number, metric: ChartMetric, locale: string): string {
  switch (metric) {
    case "requests":
      return integer(Math.round(value), locale);
    case "cost":
      return usdShort(value);
    case "tokens":
      return tokens(Math.round(value));
    case "tps":
      return String(Math.round(value));
    case "cache":
      return percent(value, locale);
    case "firstToken":
      return value === 0 ? "0" : `${value < 10 ? value.toFixed(1) : Math.round(value)}s`;
  }
}

/** A metric of one bin with its unit, as the chart's readout and tooltip show it. */
function metricText(bin: UsageTotals, metric: ChartMetric, locale: string, t: Translate): string {
  const figures = derive(bin);
  switch (metric) {
    case "tokens":
      return t("stats.readoutTokens", { value: tokens(figures.totalTokens) });
    case "cost":
      return figures.cost === null ? "—" : usd(figures.cost, locale);
    case "requests":
      return t("stats.readoutRequests", { count: bin.requests, value: integer(bin.requests, locale) });
    case "tps":
      return figures.tps === null ? "—" : t("stats.tps", { value: tpsLabel(figures.tps) });
    case "cache":
      return figures.cacheRate === null ? "—" : percent(figures.cacheRate, locale);
    case "firstToken":
      return secondsLabel(figures.firstToken);
  }
}

/** Tabs in a recessed well; the selected one sits raised on it. */
function SegmentedControl<T extends string>({
  visual,
  value,
  options,
  onChange,
}: {
  visual: ConsoleVisualTheme;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange(next: T): void;
}) {
  const { colors } = visual;
  return (
    <View
      accessibilityRole="tablist"
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        padding: 2,
        gap: 2,
        borderRadius: radius.md,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: visual.isDark ? visual.subtleSurface : colors.surface2,
      }}
    >
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="tab"
            accessibilityState={{ selected }}
            onPress={() => onChange(option.value)}
            style={(state) => ({
              paddingHorizontal: space.md,
              height: 26,
              justifyContent: "center",
              borderRadius: radius.sm,
              borderWidth: 1,
              borderColor: selected ? colors.border : "transparent",
              backgroundColor: selected
                ? visual.isDark
                  ? tint(colors.foreground, 0.08)
                  : colors.surface1
                : (state as PressState).hovered
                  ? tint(colors.foreground, 0.05)
                  : "transparent",
              ...(selected ? consoleShadow(visual) : null),
            })}
          >
            <Text style={{ ...font.small, fontWeight: selected ? "600" : "400", color: selected ? colors.foreground : colors.foregroundMuted }}>
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/** Neutral columns with the latest bin in the accent; the selected tile's columns all take the accent. Zero draws nothing. */
const MiniColumns = memo(function MiniColumns({
  visual,
  selected,
  values,
}: {
  visual: ConsoleVisualTheme;
  selected: boolean;
  values: ReadonlyArray<number | null>;
}) {
  const { colors } = visual;
  const peak = Math.max(0, ...values.map((value) => value ?? 0));
  const last = values.length - 1;
  const column = selected ? tint(colors.accent, 0.42) : tint(colors.foreground, 0.18);
  const latest = selected ? colors.accent : tint(colors.accent, 0.7);
  return (
    <View style={{ height: 26, flexDirection: "row", alignItems: "flex-end", gap: 2, borderBottomWidth: 1, borderBottomColor: tint(colors.foreground, 0.1) }}>
      {values.map((value, index) => (
        <View key={index} style={{ flex: 1, height: "100%", justifyContent: "flex-end" }}>
          {value && peak > 0 ? (
            <View
              style={{
                height: Math.max(2, (value / peak) * 24),
                borderTopLeftRadius: 2,
                borderTopRightRadius: 2,
                backgroundColor: index === last ? latest : column,
              }}
            />
          ) : null}
        </View>
      ))}
    </View>
  );
});

/** A figure that also selects the chart's series; the selected tile carries an accent edge and wash. */
const StatTile = memo(function StatTile({
  visual,
  label,
  value,
  unit,
  foot,
  width,
  compact = false,
  selected,
  onPress,
  children,
}: {
  visual: ConsoleVisualTheme;
  label: string;
  value: string;
  unit?: string;
  foot: string;
  width: number | "100%";
  compact?: boolean;
  selected: boolean;
  onPress(): void;
  children: ReactNode;
}) {
  const { colors } = visual;
  const edge = selected ? 1.5 : 1;
  const pad = (compact ? space.md : space.lg) - edge + 1;
  return (
    <Pressable
      accessibilityRole="tab"
      accessibilityState={{ selected }}
      accessibilityLabel={`${label}: ${value}${unit ? ` ${unit}` : ""}. ${foot}`}
      onPress={onPress}
      style={(state) => ({
        width,
        padding: pad,
        gap: space.xs,
        borderRadius: radius.lg,
        borderWidth: edge,
        borderColor: selected ? colors.accent : (state as PressState).hovered ? visual.borderStrong : colors.border,
        backgroundColor: colors.surface1,
        ...consoleShadow(visual),
      })}
    >
      {selected ? (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            borderRadius: radius.lg - edge,
            backgroundColor: tint(colors.accent, visual.isDark ? 0.06 : 0.04),
          }}
        />
      ) : null}
      <Text numberOfLines={1} style={{ ...font.small, color: selected ? colors.foreground : colors.foregroundMuted }}>
        {label}
      </Text>
      <View style={{ flexDirection: "row", alignItems: "baseline", gap: space.xs }}>
        {/* Proportional figures: tabular digits look loose at display sizes. */}
        <Text
          numberOfLines={1}
          style={{
            fontSize: compact ? 22 : 26,
            lineHeight: compact ? 28 : 32,
            fontWeight: "600",
            color: colors.foreground,
            flexShrink: 1,
          }}
        >
          {value}
        </Text>
        {unit ? <Text style={{ ...font.small, color: colors.foregroundMuted }}>{unit}</Text> : null}
      </View>
      <Text numberOfLines={2} style={{ ...font.caption, color: colors.foregroundMuted }}>
        {foot}
      </Text>
      <View style={{ height: 26, justifyContent: "flex-end", marginTop: "auto", paddingTop: space.xs }}>{children}</View>
    </Pressable>
  );
});

type StatsBin = UsageStats["bins"][number];

function binLabel(bin: StatsBin, binMs: number, locale: string, timeZone?: string): string {
  const day = bin.dayKey ? dayKeyLabel(bin.dayKey, locale) : dayLabel(new Date(bin.start), locale, timeZone);
  if (binMs >= 86_400_000) return day;
  const time = clockTime(bin.start, locale, false, timeZone);
  const endText = clockTime(bin.end, locale, false, timeZone);
  return `${day} ${time}–${endText}`;
}

function tickLabel(bin: StatsBin, binMs: number, locale: string, timeZone?: string): string {
  if (binMs >= 86_400_000 || binMs >= 6 * 3_600_000) {
    return bin.dayKey ? dayKeyLabel(bin.dayKey, locale) : dayLabel(new Date(bin.start), locale, timeZone);
  }
  return clockTime(bin.start, locale, false, timeZone);
}

function showsTick(
  bin: StatsBin,
  binMs: number,
  index: number,
  total: number,
  narrow: boolean,
  timeZone?: string,
  weekly = false,
): boolean {
  if (index <= 1 || index >= total - 2) return false;
  if (weekly) return index % Math.max(1, Math.ceil(total / (narrow ? 3 : 5))) === 0;
  if (binMs >= 86_400_000) return index % (narrow ? 8 : 5) === 0;
  const hour = hourInTimeZone(bin.start, timeZone);
  if (binMs >= 6 * 3_600_000) {
    if (hour !== 0) return false;
    return !narrow || Math.floor(index / 4) % 2 === 1;
  }
  return hour % (narrow ? 8 : 6) === 0;
}

/** "Nov 23 00:00 – now" for hourly ranges, "Oct 25 – Nov 23" for days: the window the range covers. */
function windowText(stats: UsageStats, locale: string, t: Translate): string {
  const period = stats.weeklyWindow;
  if (period) {
    const start = quotaDateTime(period.windowStart, locale, stats.timeZone, true);
    if (period.status === "unavailable") return t("stats.weeklyUnavailable", { start });
    if (period.status === "unstarted") return t("stats.weeklyUnstarted", { start });
    if (period.status === "expired") return t("stats.weeklyExpired", { start });
    const active = period.pools.filter(p => p.status === "active");
    const singleReset = active.every(p => Math.abs(p.resetAt! - period.resetAt!) < 60_000);
    const resets = singleReset ? quotaDateTime(period.resetAt!, locale, stats.timeZone)
      : active.map(p => `${p.label} ${quotaDateTime(p.resetAt!, locale, stats.timeZone)}`).join(" / ");
    const details = period.pools.filter(p => p.status !== "active").map(p => {
      if (p.status === "unstarted") return t("stats.poolUnstarted", { pool: p.label });
      if (p.status === "expired") return t("stats.poolExpired", { pool: p.label, reset: quotaDateTime(p.start, locale, stats.timeZone) });
      return t("stats.poolUnavailable", { pool: p.label });
    });
    return [t("stats.weeklyActive", { start, resets }), ...details].join(" · ");
  }
  const first = stats.bins[0];
  const last = stats.bins[stats.bins.length - 1];
  if (!first || !last) return "";
  const tz = stats.timeZone;
  if (stats.binMs >= 86_400_000) {
    const startDay = first.dayKey ? dayKeyLabel(first.dayKey, locale) : dayLabel(new Date(first.start), locale, tz);
    const endDay = last.dayKey ? dayKeyLabel(last.dayKey, locale) : dayLabel(new Date(last.end - 1), locale, tz);
    return `${startDay} – ${endDay}`;
  }
  const startDay = first.dayKey ? dayKeyLabel(first.dayKey, locale) : dayLabel(new Date(first.start), locale, tz);
  return t("stats.windowSince", { start: `${startDay} ${clockTime(first.start, locale, false, tz)}` });
}

const MetricChart = memo(function MetricChart({
  visual,
  stats,
  metric,
  locale,
  compact,
}: {
  visual: ConsoleVisualTheme;
  stats: UsageStats;
  metric: ChartMetric;
  locale: string;
  compact: boolean;
}) {
  const { t } = useTranslation(messages);
  const { colors } = visual;
  const bar = tint(colors.accent, visual.isDark ? 0.45 : 0.38);
  const [hovered, setHovered] = useState<number | null>(null);
  const [pointer, setPointer] = useState<number | null>(null);
  const [plotWidth, setPlotWidth] = useState(0);
  const hoverPointer = useRef(false);
  const bins = stats.bins;

  useEffect(() => {
    hoverPointer.current = false;
    setHovered(null);
    setPointer(null);
  }, [stats.range, bins.length]);

  const lastActive = useMemo(() => {
    for (let index = bins.length - 1; index >= 0; index -= 1) if (bins[index]!.requests > 0) return index;
    return Math.max(0, bins.length - 1);
  }, [bins]);
  const selected = hovered !== null && hovered < bins.length ? hovered : lastActive;
  const rawValues = useMemo(() => bins.map((entry) => metricValue(entry, metric)), [bins, metric]);
  const peak = useMemo(() => {
    const maxVal = Math.max(0, ...rawValues);
    return metric === "cache" ? 1 : niceCeiling(maxVal, metric === "firstToken" || metric === "cost");
  }, [rawValues, metric]);
  const axisTicks = useMemo(
    () => [peak, peak / 2, 0].map((tick) => formatAxisTick(tick, metric, locale)),
    [peak, metric, locale],
  );
  const barLabels = useMemo(
    () =>
      bins.map(
        (entry) =>
          `${binLabel(entry, stats.binMs, locale, stats.timeZone)}: ${
            entry.requests === 0 ? t("stats.noRequests") : metricText(entry, metric, locale, t)
          }`,
      ),
    [bins, stats.binMs, stats.timeZone, metric, locale, t],
  );
  const chartHeight = 140;
  const plotTop = 8;
  const plotHeight = chartHeight - plotTop - 4;
  const topLabel = axisTicks[0] ?? "";
  const axisWidth = Math.max(28, topLabel.length * 7.5);
  const bin = bins[selected];
  const periodKey = stats.binMs >= 86_400_000 ? "stats.perDay" : stats.binMs >= 6 * 3_600_000 ? "stats.perSixHours" : "stats.perHour";
  const columnWidth = bins.length > 0 ? plotWidth / bins.length : 0;
  const tooltipBin = pointer !== null ? bins[pointer] : undefined;
  const tooltipCenter = pointer === null ? 0 : (pointer + 0.5) * columnWidth;
  // Beside the bar, on the roomier side, when it fits; otherwise centered on the bar and kept inside the plot.
  const tooltipWidth = Math.min(210, plotWidth);
  const rightOfBar = tooltipCenter + columnWidth / 2 + 6;
  const leftOfBar = tooltipCenter - columnWidth / 2 - 6 - tooltipWidth;
  const fitsRight = rightOfBar + tooltipWidth <= plotWidth;
  const fitsLeft = leftOfBar >= 0;
  const centered = Math.min(Math.max(tooltipCenter - tooltipWidth / 2, 0), plotWidth - tooltipWidth);
  const tooltipLeft =
    tooltipCenter < plotWidth / 2
      ? fitsRight
        ? rightOfBar
        : fitsLeft
          ? leftOfBar
          : centered
      : fitsLeft
        ? leftOfBar
        : fitsRight
          ? rightOfBar
          : centered;

  return (
    <ConsoleCard visual={visual} style={{ padding: space.lg }}>
      <Pressable
        accessible={false}
        focusable={false}
        onPress={() => {
          if (!hoverPointer.current) {
            setHovered(null);
            setPointer(null);
          }
        }}
        style={{ gap: space.md }}
      >
        <View
          style={{
            flexDirection: compact ? "column" : "row",
            alignItems: compact ? "flex-start" : "baseline",
            gap: compact ? 2 : space.md,
          }}
        >
        <View style={{ flexDirection: "row", alignItems: "baseline", gap: space.sm, flex: compact ? undefined : 1, minWidth: 0 }}>
          <Text numberOfLines={1} style={{ ...font.heading, color: colors.foreground, flexShrink: 1 }}>
            {t(METRIC_LABEL[metric])}
          </Text>
          <Text numberOfLines={1} style={{ ...font.small, color: colors.foregroundMuted }}>
            {stats.binMs < 3_600_000 ? t("stats.perMinutes", { count: stats.binMs / 60_000 }) : t(periodKey)}
          </Text>
        </View>
        {bin ? (
          <Text numberOfLines={1} style={{ ...font.small, color: colors.foregroundMuted }}>
            {`${binLabel(bin, stats.binMs, locale, stats.timeZone)}   `}
            <Text style={{ color: colors.foreground, fontWeight: "600", ...tabular }}>
              {bin.requests === 0 ? t("stats.noRequests") : metricText(bin, metric, locale, t)}
            </Text>
          </Text>
        ) : null}
      </View>

      <View style={{ flexDirection: "row", gap: space.sm }}>
        <View style={{ width: axisWidth, height: chartHeight }}>
          {axisTicks.map((label, index) => (
            <Text
              key={index}
              style={{
                ...font.caption,
                ...tabular,
                color: colors.foregroundMuted,
                position: "absolute",
                right: 0,
                top: plotTop + (index * plotHeight) / 2 - 8,
                lineHeight: 16,
              }}
            >
              {label}
            </Text>
          ))}
        </View>
        <View style={{ flex: 1 }} onLayout={(event) => setPlotWidth(event.nativeEvent.layout.width)}>
          <View style={{ height: chartHeight }}>
            <View style={{ position: "absolute", left: 0, right: 0, top: plotTop, height: 1, backgroundColor: tint(colors.foreground, 0.05) }} />
            <View style={{ position: "absolute", left: 0, right: 0, top: plotTop + plotHeight / 2, height: 1, backgroundColor: tint(colors.foreground, 0.05) }} />
            <View style={{ position: "absolute", left: 0, right: 0, top: plotTop + plotHeight, height: 1, backgroundColor: tint(colors.foreground, 0.12) }} />
            <View style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: chartHeight - plotTop - plotHeight, flexDirection: "row" }}>
              {bins.map((entry, index) => {
                const active = index === selected;
                const val = rawValues[index] ?? 0;
                const height = val > 0 && peak > 0 ? Math.max(3, Math.min(1, val / peak) * plotHeight) : 0;
                return (
                  <Pressable
                    key={entry.start}
                    accessibilityRole="button"
                    accessibilityLabel={barLabels[index]}
                    onHoverIn={() => {
                      hoverPointer.current = true;
                      setHovered(index);
                      setPointer(index);
                    }}
                    onHoverOut={() => {
                      hoverPointer.current = false;
                      setHovered((current) => (current === index ? null : current));
                      setPointer((current) => (current === index ? null : current));
                    }}
                    onPress={(event) => {
                      event.stopPropagation?.();
                      if (hoverPointer.current) {
                        setHovered(index);
                        setPointer(index);
                        return;
                      }
                      setHovered((current) => (current === index ? null : index));
                      setPointer((current) => (current === index ? null : index));
                    }}
                    style={(state) => ({
                      flex: 1,
                      height: "100%",
                      alignItems: "center",
                      justifyContent: "flex-end",
                      backgroundColor: active
                        ? tint(colors.foreground, 0.04)
                        : (state as PressState).hovered
                          ? tint(colors.foreground, 0.03)
                          : "transparent",
                    })}
                  >
                    {height > 0 ? (
                      <View
                        style={{
                          width: "62%",
                          maxWidth: 24,
                          height,
                          borderTopLeftRadius: 3,
                          borderTopRightRadius: 3,
                          backgroundColor: active ? colors.accent : bar,
                        }}
                      />
                    ) : null}
                  </Pressable>
                );
              })}
            </View>

          </View>
          <View style={{ flexDirection: "row", marginTop: space.xs, height: 16 }}>
            {bins.map((entry, index) => (
              <View key={entry.start} style={{ flex: 1, alignItems: "center" }}>
                {showsTick(
                  entry,
                  stats.binMs,
                  index,
                  bins.length,
                  compact || (plotWidth > 0 && plotWidth < 420),
                  stats.timeZone,
                  stats.range === "weekly",
                ) ? (
                  <View pointerEvents="none" style={{ position: "absolute", width: 76, alignItems: "center" }}>
                    <Text numberOfLines={1} style={{ ...font.caption, ...tabular, color: colors.foregroundMuted }}>
                      {tickLabel(entry, stats.binMs, locale, stats.timeZone)}
                    </Text>
                  </View>
                ) : null}
              </View>
            ))}
          </View>
            {tooltipBin && columnWidth > 0 ? (
              <View
                pointerEvents="none"
                style={{
                  position: "absolute",
                  zIndex: 10,
                  top: 0,
                  left: tooltipLeft,
                  width: tooltipWidth,
                  padding: space.sm + 2,
                  gap: 3,
                  borderRadius: radius.md,
                  borderWidth: 1,
                  borderColor: visual.borderStrong,
                  backgroundColor: colors.surface2,
                  shadowColor: "#000000",
                  shadowOpacity: visual.isDark ? 0.35 : 0.08,
                  shadowRadius: 10,
                  shadowOffset: { width: 0, height: 4 },
                  elevation: 4,
                }}
              >
                <Text numberOfLines={1} style={{ ...font.caption, ...tabular, color: colors.foregroundMuted, marginBottom: 2 }}>
                  {binLabel(tooltipBin, stats.binMs, locale, stats.timeZone)}
                </Text>
                {tooltipBin.requests === 0 ? (
                  <Text style={{ ...font.small, color: colors.foreground }}>{t("stats.noRequests")}</Text>
                ) : (
                  METRICS.map((item) => (
                    <View key={item} style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                      <Text numberOfLines={1} style={{ ...font.caption, color: item === metric ? colors.foreground : colors.foregroundMuted, flex: 1 }}>
                        {t(METRIC_LABEL[item])}
                      </Text>
                      <Text
                        numberOfLines={1}
                        style={{
                          ...font.caption,
                          ...tabular,
                          color: colors.foreground,
                          fontWeight: item === metric ? "600" : "400",
                        }}
                      >
                        {item === "requests"
                          ? integer(tooltipBin.requests, locale)
                          : item === "tokens"
                            ? tokens(derive(tooltipBin).totalTokens)
                            : metricText(tooltipBin, item, locale, t)}
                      </Text>
                    </View>
                  ))
                )}
              </View>
            ) : null}
        </View>
      </View>
      </Pressable>
    </ConsoleCard>
  );
});

type SortKey = "requests" | "tokens" | "cost" | "context" | "output" | "speed" | "cache" | "firstToken";
type ShareKey = "requests" | "tokens" | "cost";

function sortValue(figures: ReturnType<typeof derive>, key: SortKey): number | null {
  switch (key) {
    case "requests":
      return figures.requests;
    case "tokens":
      return figures.totalTokens;
    case "cost":
      return figures.cost;
    case "context":
      return figures.context;
    case "output":
      return figures.output;
    case "speed":
      return figures.tps;
    case "cache":
      return figures.cacheRate;
    case "firstToken":
      return figures.firstToken;
  }
}

function shareValue(figures: ReturnType<typeof derive>, key: ShareKey): number {
  if (key === "requests") return figures.requests;
  if (key === "cost") return figures.cost ?? 0;
  return figures.totalTokens;
}

/**
 * A row's name behind its series dot, with a thin bar of its share in the same color laid under it.
 * The bar sits outside the layout, so the row stays one line and every figure shares the name's baseline.
 */
function SeriesNameCell({
  visual,
  color,
  label,
  share,
  locale,
}: {
  visual: ConsoleVisualTheme;
  color: string;
  label: string;
  share: number | null;
  locale: string;
}) {
  const { colors } = visual;
  return (
    <View style={{ flex: 1, minWidth: 0, alignSelf: "stretch", justifyContent: "center", marginRight: space.lg }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <SeriesDot color={color} size={7} />
        <Text numberOfLines={1} style={{ ...font.small, fontWeight: "500", color: colors.foreground, flexShrink: 1 }}>
          {label}
        </Text>
        <Text style={{ ...font.caption, ...tabular, color: colors.foregroundMuted }}>
          {share === null ? "—" : share > 0 && share < 0.001 ? `<${percent(0.001, locale)}` : percent(share, locale)}
        </Text>
      </View>
      {/* Below one percent the bar would be a stray speck; the figure beside the name carries it. */}
      {share !== null && share >= 0.01 ? (
        <View style={{ position: "absolute", left: 15, right: 0, bottom: 6, height: 2.5 }}>
          <View
            style={{
              width: `${Math.min(1, share) * 100}%`,
              height: 2.5,
              borderRadius: 1.25,
              backgroundColor: tint(color, visual.isDark ? 0.75 : 0.85),
            }}
          />
        </View>
      ) : null}
    </View>
  );
}

const ModelTable = memo(function ModelTable({
  visual,
  stats,
  locale,
  wide,
  selectedModel,
  onSelectModel,
  onEditPricing,
}: {
  visual: ConsoleVisualTheme;
  stats: UsageStats;
  locale: string;
  wide: boolean;
  selectedModel: string | null;
  onSelectModel(model: string | null): void;
  onEditPricing(pricingKey: string): void;
}) {
  const { t } = useTranslation(messages);
  const { colors, seriesPalette } = visual;
  const [sort, setSort] = useState<{ key: SortKey; descending: boolean }>({ key: "tokens", descending: true });
  // The share bar shows whichever additive column the table is sorted by; tokens otherwise.
  const shareKey: ShareKey = sort.key === "requests" || sort.key === "cost" ? sort.key : "tokens";
  const rows = useMemo(() => {
    const list = stats.models.map((model) => ({ model, figures: derive(model) }));
    list.sort((left, right) => {
      const a = sortValue(left.figures, sort.key);
      const b = sortValue(right.figures, sort.key);
      // Rows without the figure (an unpriced model's cost) always sit at the bottom.
      if (a === null || b === null) return a === null ? (b === null ? 0 : 1) : -1;
      return sort.descending ? b - a : a - b;
    });
    return list;
  }, [stats.models, sort]);
  const totals = useMemo(() => derive(sumTotals(stats.models)), [stats.models]);
  const shareTotal = rows.reduce((sum, row) => sum + shareValue(row.figures, shareKey), 0);

  const columns: ReadonlyArray<{ key: SortKey; label: string; width: number }> = [
    { key: "requests", label: t("stats.col.requests"), width: 70 },
    { key: "tokens", label: t("stats.col.tokens"), width: 66 },
    { key: "cost", label: t("stats.col.cost"), width: 78 },
    { key: "context", label: t("stats.col.context"), width: 86 },
    { key: "output", label: t("stats.col.output"), width: 80 },
    { key: "speed", label: t("stats.col.speed"), width: 78 },
    { key: "cache", label: t("stats.col.cache"), width: 66 },
    { key: "firstToken", label: t("stats.col.firstToken"), width: 78 },
  ];

  const cellsOf = (figures: ReturnType<typeof derive>): Record<SortKey, string> => ({
    requests: integer(figures.requests, locale),
    tokens: tokens(figures.totalTokens),
    cost: figures.cost === null ? "—" : usdFixed(figures.cost, locale),
    context: figures.context === null ? "—" : tokens(Math.round(figures.context)),
    output: figures.output === null ? "—" : tokens(Math.round(figures.output)),
    speed: figures.tps === null ? "—" : t("stats.tps", { value: tpsLabel(figures.tps) }),
    cache: figures.cacheRate === null ? "—" : percent(figures.cacheRate, locale),
    firstToken: secondsFixed(figures.firstToken),
  });

  const toggleSort = (key: SortKey) =>
    setSort((current) => (current.key === key ? { key, descending: !current.descending } : { key, descending: true }));

  const rowFrame = {
    paddingHorizontal: space.sm,
    marginHorizontal: -space.sm,
    borderRadius: radius.md,
  } as const;

  const nameCell = (label: string, share: number | null, color: string) => (
    <SeriesNameCell visual={visual} color={color} label={label} share={share} locale={locale} />
  );

  const costCell = (pricingKey: string, model: string, text: string, unpriced: boolean, width?: number) => (
    <Pressable
      key="cost"
      accessibilityRole="button"
      accessibilityLabel={t("pricing.editFor", { model })}
      hitSlop={6}
      onPress={(event) => {
        event.stopPropagation?.();
        onEditPricing(pricingKey);
      }}
      style={(state) => ({ width, alignItems: "flex-end", opacity: (state as PressState).hovered ? 0.7 : 1 })}
    >
      <Text numberOfLines={1} style={{ ...font.small, ...tabular, color: unpriced ? colors.statusWarning : colors.foreground }}>
        {text}
      </Text>
    </Pressable>
  );

  return (
    <ConsoleCard visual={visual} style={{ padding: space.lg, gap: space.sm }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", columnGap: space.sm, rowGap: 2, marginBottom: space.xs }}>
        <Text style={{ ...font.heading, color: colors.foreground, flexGrow: 1 }}>{t("stats.models")}</Text>
        <Text style={{ ...font.caption, color: colors.foregroundMuted }}>{t("stats.modelsHint")}</Text>
      </View>

      {wide ? (
        <View
          style={{
            ...rowFrame,
            flexDirection: "row",
            alignItems: "flex-end",
            paddingBottom: space.sm,
            borderBottomWidth: 1,
            borderBottomColor: colors.border,
            borderRadius: 0,
          }}
        >
          <Text style={{ ...font.caption, color: colors.foregroundMuted, flex: 1 }}>{t("stats.col.model")}</Text>
          {columns.map((column) => {
            const active = sort.key === column.key;
            return (
              <Pressable
                key={column.key}
                accessibilityRole="button"
                accessibilityLabel={t("stats.sortBy", { column: column.label })}
                accessibilityState={{ selected: active }}
                onPress={() => toggleSort(column.key)}
                style={(state) => ({
                  width: column.width,
                  flexDirection: "row",
                  justifyContent: "flex-end",
                  alignItems: "center",
                  gap: 2,
                  opacity: (state as PressState).hovered && !active ? 0.75 : 1,
                })}
              >
                {active ? <Icon name={sort.descending ? "ArrowDown" : "ArrowUp"} size={11} color={colors.foreground} /> : null}
                <Text
                  numberOfLines={1}
                  style={{ ...font.caption, color: active ? colors.foreground : colors.foregroundMuted, fontWeight: active ? "600" : "400" }}
                >
                  {column.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      <View>
        {rows.map(({ model, figures }, index) => {
          const share =
            shareKey === "cost" && figures.cost === null ? null : shareTotal > 0 ? shareValue(figures, shareKey) / shareTotal : 0;
          const active = selectedModel === model.label;
          const dimmed = selectedModel !== null && !active;
          const cells = cellsOf(figures);
          const series = seriesPalette[index % seriesPalette.length]!;
          return (
            <Pressable
              key={model.label}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              onPress={() => onSelectModel(active ? null : model.label)}
              style={(state) => ({
                ...rowFrame,
                minHeight: wide ? 44 : undefined,
                paddingVertical: wide ? 0 : space.sm,
                flexDirection: wide ? "row" : "column",
                alignItems: wide ? "center" : "stretch",
                gap: wide ? 0 : space.xs,
                borderTopWidth: index === 0 ? 0 : 1,
                borderTopColor: colors.border,
                opacity: dimmed ? 0.5 : 1,
                backgroundColor: active
                  ? tint(colors.foreground, 0.05)
                  : (state as PressState).hovered
                    ? tint(colors.foreground, 0.03)
                    : "transparent",
              })}
            >
              {wide ? (
                <>
                  {nameCell(model.label, share, series)}
                  {columns.map((column) =>
                    column.key === "cost" ? (
                      costCell(model.pricingKey, model.label, cells.cost, figures.cost === null, column.width)
                    ) : (
                      <Text
                        key={column.key}
                        numberOfLines={1}
                        style={{ ...font.small, ...tabular, color: colors.foreground, width: column.width, textAlign: "right" }}
                      >
                        {cells[column.key]}
                      </Text>
                    ),
                  )}
                </>
              ) : (
                <>
                  <View style={{ flexDirection: "row", alignItems: "center", minHeight: 42 }}>
                    {nameCell(model.label, share, series)}
                    <Text style={{ ...font.small, ...tabular, fontWeight: "600", color: colors.foreground }}>
                      {t("stats.readoutTokens", { value: cells.tokens })}
                    </Text>
                  </View>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", columnGap: space.sm }}>
                    <Muted colors={colors} small>
                      {t("stats.readoutRequests", { count: figures.requests, value: integer(figures.requests, locale) })}
                    </Muted>
                    {costCell(
                      model.pricingKey,
                      model.label,
                      figures.cost === null ? t("pricing.unpriced") : cells.cost,
                      figures.cost === null,
                    )}
                    <Muted colors={colors} small>
                      {[
                        `${t("stats.col.context")} ${cells.context}`,
                        `${t("stats.col.output")} ${cells.output}`,
                        cells.speed,
                        `${t("stats.col.cache")} ${cells.cache}`,
                        `${t("stats.col.firstToken")} ${cells.firstToken}`,
                      ].join(" · ")}
                    </Muted>
                  </View>
                </>
              )}
            </Pressable>
          );
        })}

        {rows.length > 1 ? (
          <View
            style={{
              ...rowFrame,
              flexDirection: wide ? "row" : "column",
              alignItems: wide ? "center" : "stretch",
              minHeight: wide ? 44 : undefined,
              paddingVertical: wide ? 0 : space.sm,
              gap: wide ? 0 : space.xs,
              borderTopWidth: 1,
              borderTopColor: colors.border,
              borderRadius: 0,
            }}
          >
            {(() => {
              const cells = cellsOf(totals);
              const label = (
                <Text style={{ ...font.small, fontWeight: "600", color: colors.foreground, flex: 1 }}>
                  {t("stats.col.total")}
                </Text>
              );
              return wide ? (
                <>
                  {label}
                  {columns.map((column) => (
                    <Text
                      key={column.key}
                      numberOfLines={1}
                      style={{
                        ...font.small,
                        ...tabular,
                        fontWeight: "600",
                        color: column.key === "cost" && totals.cost === null ? colors.statusWarning : colors.foreground,
                        width: column.width,
                        textAlign: "right",
                      }}
                    >
                      {cells[column.key]}
                    </Text>
                  ))}
                </>
              ) : (
                <>
                  <View style={{ flexDirection: "row", alignItems: "center" }}>
                    {label}
                    <Text style={{ ...font.small, ...tabular, fontWeight: "600", color: colors.foreground }}>
                      {t("stats.readoutTokens", { value: cells.tokens })}
                    </Text>
                  </View>
                  <Muted colors={colors} small>
                    {(totals.requests === 0
                      ? [t("stats.readoutRequests", { count: 0, value: integer(0, locale) })]
                      : [t("stats.readoutRequests", { count: totals.requests, value: integer(totals.requests, locale) }), cells.cost, cells.speed, `${t("stats.col.cache")} ${cells.cache}`]
                    ).join(" · ")}
                  </Muted>
                </>
              );
            })()}
          </View>
        ) : null}
      </View>
    </ConsoleCard>
  );
});

type HealthColumnKey = "requests" | "success" | "retries" | "firstToken" | "speed" | "cache" | "status";

function successLabel(value: number | null): string {
  if (value === null) return "—";
  return `${(value * 100).toFixed(1).replace(/\.0$/, "")}%`;
}

function healthTone(state: ModelHealthState): Tone {
  switch (state) {
    case "healthy":
      return "success";
    case "errors":
      return "danger";
    case "retries":
      return "warning";
    default:
      return "neutral";
  }
}

function healthLabel(state: ModelHealthState, t: InsightsTranslate): string {
  switch (state) {
    case "low-sample":
      return t("model.status.lowSample");
    case "errors":
      return t("model.status.errors");
    case "retries":
      return t("model.status.retries");
    case "healthy":
      return t("model.status.healthy");
  }
}

const ModelHealthCard = memo(function ModelHealthCard({
  visual,
  models,
  locale,
  wide,
}: {
  visual: ConsoleVisualTheme;
  models: UsageStats["models"];
  locale: string;
  wide: boolean;
}) {
  const { t } = useTranslation(insightsMessages);
  const { colors } = visual;
  const columns: ReadonlyArray<{ key: HealthColumnKey; label: string; width: number; align: "left" | "right" }> = [
    { key: "requests", label: t("model.col.requests"), width: 60, align: "right" },
    { key: "success", label: t("model.col.success"), width: 68, align: "right" },
    { key: "retries", label: t("model.col.retries"), width: 52, align: "right" },
    { key: "firstToken", label: t("model.col.firstToken"), width: 96, align: "right" },
    { key: "speed", label: t("model.col.speed"), width: 68, align: "right" },
    { key: "cache", label: t("model.col.cache"), width: 60, align: "right" },
    { key: "status", label: t("model.col.status"), width: 96, align: "left" },
  ];
  const cellsOf = (health: ModelHealth): Record<HealthColumnKey, string> => ({
    requests: integer(health.requests, locale),
    success: successLabel(health.successRate),
    retries: integer(health.retries, locale),
    firstToken: secondsFixed(health.firstTokenSeconds),
    speed: health.tps === null ? "—" : health.tps.toFixed(1),
    cache: health.cacheHit === null ? "—" : percent(health.cacheHit, locale),
    status: healthLabel(health.state, t),
  });
  return (
    <ConsoleCard visual={visual} style={{ padding: space.lg, gap: space.sm }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", columnGap: space.sm, rowGap: 2, marginBottom: space.xs }}>
        <Text style={{ ...font.heading, color: colors.foreground, flexGrow: 1 }}>{t("model.healthTitle")}</Text>
        <Text style={{ ...font.caption, color: colors.foregroundMuted }}>{t("model.healthHint")}</Text>
      </View>
      {wide ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "flex-end",
            columnGap: space.md,
            paddingHorizontal: space.sm,
            marginHorizontal: -space.sm,
            paddingBottom: space.sm,
            borderBottomWidth: 1,
            borderBottomColor: colors.border,
          }}
        >
          <Text style={{ ...font.caption, color: colors.foregroundMuted, flex: 1 }}>{t("model.col.model")}</Text>
          {columns.map((column) => (
            <Text
              key={column.key}
              style={{ ...font.caption, color: colors.foregroundMuted, width: column.width, textAlign: column.align }}
            >
              {column.label}
            </Text>
          ))}
        </View>
      ) : null}
      <View>
        {models.map((model, index) => {
          const health = modelHealth(model);
          const cells = cellsOf(health);
          const series = visual.seriesPalette[index % visual.seriesPalette.length]!;
          return (
            <View
              key={model.label}
              style={{
                paddingHorizontal: space.sm,
                marginHorizontal: -space.sm,
                paddingVertical: wide ? 0 : space.sm,
                minHeight: wide ? 40 : undefined,
                flexDirection: wide ? "row" : "column",
                alignItems: wide ? "center" : "stretch",
                gap: wide ? space.md : space.xs,
                borderTopWidth: index === 0 ? 0 : 1,
                borderTopColor: colors.border,
              }}
            >
              {wide ? (
                <>
                  <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.sm }}>
                    <SeriesDot color={series} size={7} />
                    <Text numberOfLines={1} style={{ ...font.small, color: colors.foreground, flexShrink: 1 }}>
                      {model.label}
                    </Text>
                  </View>
                  {columns.map((column) =>
                    column.key === "status" ? (
                      <View key={column.key} style={{ width: column.width, alignItems: "flex-start" }}>
                        <Badge
                          colors={colors}
                          tone={healthTone(health.state)}
                          label={cells.status}
                          maxWidth={column.width}
                        />
                      </View>
                    ) : (
                      <Text
                        key={column.key}
                        numberOfLines={1}
                        style={{ ...font.small, ...tabular, color: colors.foreground, width: column.width, textAlign: "right" }}
                      >
                        {cells[column.key]}
                      </Text>
                    ),
                  )}
                </>
              ) : (
                <>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                    <SeriesDot color={series} size={7} />
                    <Text numberOfLines={1} style={{ ...font.small, fontWeight: "500", color: colors.foreground, flexShrink: 1 }}>
                      {model.label}
                    </Text>
                    <View style={{ flex: 1 }} />
                    <Badge colors={colors} tone={healthTone(health.state)} label={cells.status} maxWidth={160} />
                  </View>
                  <Muted colors={colors} small>
                    {[
                      `${t("model.col.requests")} ${cells.requests}`,
                      `${t("model.col.success")} ${cells.success}`,
                      `${t("model.col.retries")} ${cells.retries}`,
                      `${t("model.col.firstToken")} ${cells.firstToken}`,
                      `${t("model.col.speed")} ${cells.speed}`,
                      `${t("model.col.cache")} ${cells.cache}`,
                    ].join(" · ")}
                  </Muted>
                </>
              )}
            </View>
          );
        })}
      </View>
    </ConsoleCard>
  );
});

interface AccountBreakdownRow extends UsageTotals {
  accountId: string;
  label: string;
  conversations: number;
}

const ZERO_TOTALS: UsageTotals = {
  requests: 0,
  input: 0,
  cached: 0,
  output: 0,
  generationSeconds: 0,
  firstTokenSeconds: 0,
  cost: 0,
  pricedRequests: 0,
  thinking: 0,
  timedRequests: 0,
  compactions: 0,
  compactionOutput: 0,
  errors: 0,
  retries: 0,
};

const AccountTable = memo(function AccountTable({
  visual,
  rowsData,
  locale,
  wide,
  selectedAccountId,
  onSelectAccount,
}: {
  visual: ConsoleVisualTheme;
  rowsData: readonly AccountBreakdownRow[];
  locale: string;
  wide: boolean;
  selectedAccountId: string | null;
  onSelectAccount(accountId: string | null): void;
}) {
  const { t } = useTranslation(messages);
  const { colors, seriesPalette } = visual;
  const [sort, setSort] = useState<{ key: SortKey; descending: boolean }>({ key: "tokens", descending: true });
  const shareKey: ShareKey = sort.key === "requests" || sort.key === "cost" ? sort.key : "tokens";
  const rows = useMemo(() => {
    const list = rowsData.map((account) => ({ account, figures: derive(account) }));
    list.sort((left, right) => {
      const a = sortValue(left.figures, sort.key);
      const b = sortValue(right.figures, sort.key);
      if (a === null || b === null) return a === null ? (b === null ? 0 : 1) : -1;
      if (b !== a) return sort.descending ? b - a : a - b;
      if (left.account.accountId === UNATTRIBUTED_ACCOUNT_ID) return 1;
      if (right.account.accountId === UNATTRIBUTED_ACCOUNT_ID) return -1;
      return left.account.label.localeCompare(right.account.label);
    });
    return list;
  }, [rowsData, sort]);
  const totals = useMemo(() => derive(sumTotals(rowsData)), [rowsData]);
  const shareTotal = useMemo(() => rows.reduce((sum, row) => sum + shareValue(row.figures, shareKey), 0), [rows, shareKey]);

  const columns: ReadonlyArray<{ key: SortKey; label: string; width: number }> = [
    { key: "requests", label: t("stats.col.requests"), width: 70 },
    { key: "tokens", label: t("stats.col.tokens"), width: 66 },
    { key: "cost", label: t("stats.col.cost"), width: 78 },
    { key: "context", label: t("stats.col.context"), width: 86 },
    { key: "output", label: t("stats.col.output"), width: 80 },
    { key: "speed", label: t("stats.col.speed"), width: 78 },
    { key: "cache", label: t("stats.col.cache"), width: 66 },
    { key: "firstToken", label: t("stats.col.firstToken"), width: 78 },
  ];

  const cellsOf = (figures: ReturnType<typeof derive>): Record<SortKey, string> => ({
    requests: integer(figures.requests, locale),
    tokens: tokens(figures.totalTokens),
    cost: figures.cost === null ? "—" : usdFixed(figures.cost, locale),
    context: figures.context === null ? "—" : tokens(Math.round(figures.context)),
    output: figures.output === null ? "—" : tokens(Math.round(figures.output)),
    speed: figures.tps === null ? "—" : t("stats.tps", { value: tpsLabel(figures.tps) }),
    cache: figures.cacheRate === null ? "—" : percent(figures.cacheRate, locale),
    firstToken: secondsFixed(figures.firstToken),
  });

  const toggleSort = (key: SortKey) =>
    setSort((current) => (current.key === key ? { key, descending: !current.descending } : { key, descending: true }));

  const rowFrame = {
    paddingHorizontal: space.sm,
    marginHorizontal: -space.sm,
    borderRadius: radius.md,
  } as const;

  const nameCell = (label: string, share: number | null, color: string) => (
    <SeriesNameCell visual={visual} color={color} label={label} share={share} locale={locale} />
  );

  return (
    <ConsoleCard visual={visual} style={{ padding: space.lg, gap: space.sm }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", columnGap: space.sm, rowGap: 2, marginBottom: space.xs }}>
        <Text style={{ ...font.heading, color: colors.foreground, flexGrow: 1 }}>{t("stats.accountsTable")}</Text>
        <Text style={{ ...font.caption, color: colors.foregroundMuted }}>{t("stats.accountsHint")}</Text>
      </View>

      {wide ? (
        <View
          style={{
            ...rowFrame,
            flexDirection: "row",
            alignItems: "flex-end",
            paddingBottom: space.sm,
            borderBottomWidth: 1,
            borderBottomColor: colors.border,
            borderRadius: 0,
          }}
        >
          <Text style={{ ...font.caption, color: colors.foregroundMuted, flex: 1 }}>{t("stats.colAccount")}</Text>
          {columns.map((column) => {
            const active = sort.key === column.key;
            return (
              <Pressable
                key={column.key}
                accessibilityRole="button"
                accessibilityLabel={t("stats.sortBy", { column: column.label })}
                accessibilityState={{ selected: active }}
                onPress={() => toggleSort(column.key)}
                style={(state) => ({
                  width: column.width,
                  flexDirection: "row",
                  justifyContent: "flex-end",
                  alignItems: "center",
                  gap: 2,
                  opacity: (state as PressState).hovered && !active ? 0.75 : 1,
                })}
              >
                {active ? <Icon name={sort.descending ? "ArrowDown" : "ArrowUp"} size={11} color={colors.foreground} /> : null}
                <Text
                  numberOfLines={1}
                  style={{ ...font.caption, color: active ? colors.foreground : colors.foregroundMuted, fontWeight: active ? "600" : "400" }}
                >
                  {column.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      <View>
        {rows.map(({ account, figures }, index) => {
          const share =
            shareKey === "cost" && figures.cost === null ? null : shareTotal > 0 ? shareValue(figures, shareKey) / shareTotal : 0;
          const active = selectedAccountId === account.accountId;
          const dimmed = selectedAccountId !== null && !active;
          const cells = cellsOf(figures);
          const series = seriesPalette[index % seriesPalette.length]!;
          return (
            <Pressable
              key={account.accountId}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              onPress={() => onSelectAccount(active ? null : account.accountId)}
              style={(state) => ({
                ...rowFrame,
                minHeight: wide ? 44 : undefined,
                paddingVertical: wide ? 0 : space.sm,
                flexDirection: wide ? "row" : "column",
                alignItems: wide ? "center" : "stretch",
                gap: wide ? 0 : space.xs,
                borderTopWidth: index === 0 ? 0 : 1,
                borderTopColor: colors.border,
                opacity: dimmed ? 0.5 : 1,
                backgroundColor: active
                  ? tint(colors.foreground, 0.05)
                  : (state as PressState).hovered
                    ? tint(colors.foreground, 0.03)
                    : "transparent",
              })}
            >
              {wide ? (
                <>
                  {nameCell(account.label, share, series)}
                  {columns.map((column) => (
                    <Text
                      key={column.key}
                      numberOfLines={1}
                      style={{ ...font.small, ...tabular, color: colors.foreground, width: column.width, textAlign: "right" }}
                    >
                      {cells[column.key]}
                    </Text>
                  ))}
                </>
              ) : (
                <>
                  <View style={{ flexDirection: "row", alignItems: "center", minHeight: 42 }}>
                    {nameCell(account.label, share, series)}
                    <Text style={{ ...font.small, ...tabular, fontWeight: "600", color: colors.foreground }}>
                      {t("stats.readoutTokens", { value: cells.tokens })}
                    </Text>
                  </View>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", columnGap: space.sm }}>
                    <Muted colors={colors} small>
                      {(figures.requests === 0
                        ? [t("stats.readoutRequests", { count: 0, value: integer(0, locale) })]
                        : [
                            t("stats.readoutRequests", { count: figures.requests, value: integer(figures.requests, locale) }),
                            cells.cost,
                            cells.speed,
                            `${t("stats.col.cache")} ${cells.cache}`,
                          ]
                      ).join(" · ")}
                    </Muted>
                  </View>
                </>
              )}
            </Pressable>
          );
        })}

        {rows.length > 1 ? (
          <View
            style={{
              ...rowFrame,
              flexDirection: wide ? "row" : "column",
              alignItems: wide ? "center" : "stretch",
              minHeight: wide ? 44 : undefined,
              paddingVertical: wide ? 0 : space.sm,
              gap: wide ? 0 : space.xs,
              borderTopWidth: 1,
              borderTopColor: colors.border,
              borderRadius: 0,
            }}
          >
            {(() => {
              const cells = cellsOf(totals);
              const label = (
                <Text style={{ ...font.small, fontWeight: "600", color: colors.foreground, flex: 1 }}>
                  {t("stats.col.total")}
                </Text>
              );
              return wide ? (
                <>
                  {label}
                  {columns.map((column) => (
                    <Text
                      key={column.key}
                      numberOfLines={1}
                      style={{
                        ...font.small,
                        ...tabular,
                        fontWeight: "600",
                        color: column.key === "cost" && totals.cost === null ? colors.statusWarning : colors.foreground,
                        width: column.width,
                        textAlign: "right",
                      }}
                    >
                      {cells[column.key]}
                    </Text>
                  ))}
                </>
              ) : (
                <>
                  <View style={{ flexDirection: "row", alignItems: "center" }}>
                    {label}
                    <Text style={{ ...font.small, ...tabular, fontWeight: "600", color: colors.foreground }}>
                      {t("stats.readoutTokens", { value: cells.tokens })}
                    </Text>
                  </View>
                  <Muted colors={colors} small>
                    {(totals.requests === 0
                      ? [t("stats.readoutRequests", { count: 0, value: integer(0, locale) })]
                      : [t("stats.readoutRequests", { count: totals.requests, value: integer(totals.requests, locale) }), cells.cost, cells.speed, `${t("stats.col.cache")} ${cells.cache}`]
                    ).join(" · ")}
                  </Muted>
                </>
              );
            })()}
          </View>
        ) : null}
      </View>
    </ConsoleCard>
  );
});

type TopConvSort = "cost" | "tokens" | "requests";

function RequestFlagBadges({
  colors,
  row,
  t,
  label,
}: {
  colors: Colors;
  row: ConversationRequestRow;
  t: InsightsTranslate;
  /** Optional visible label, used by the stacked card layout. */
  label?: string;
}) {
  const descriptors = requestFlagDescriptors(row);
  if (descriptors.length === 0) return null;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 4 }}>
      {label ? <Text style={{ ...font.caption, color: colors.foregroundMuted }}>{label}</Text> : null}
      {descriptors.map((descriptor, index) => (
        <Badge
          key={`${descriptor.flag}-${index}`}
          colors={colors}
          tone={requestFlagTone(descriptor.flag)}
          label={requestFlagText(descriptor, t)}
        />
      ))}
    </View>
  );
}

function ConversationAuditDialog({
  colors,
  conversationId,
  fallbackTitle,
  accountId, range, model,
  locale,
  onClose,
}: {
  colors: Colors;
  conversationId: string;
  fallbackTitle: string;
  accountId: string | null;
  range: StatsRange;
  model: string | null;
  locale: string;
  onClose(): void;
}) {
  const { t } = useTranslation(messages);
  const { t: ti } = useTranslation(insightsMessages);
  const toast = useToast();
  const readDetail = useRpc(conversationUsageDetailRpc);
  const [showAll, setShowAll] = useState(false);
  const [contentWidth, setContentWidth] = useState(0);
  const [noteVisible, setNoteVisible] = useState(false);
  const query = useQuery({
    queryKey: ["antigravity-accounts", "stats", "email", "conversation-detail", conversationId, accountId, range, model],
    queryFn: () => readDetail({ conversationId, range, accountId: accountId ?? undefined, model: model ?? undefined }),
    staleTime: 15_000,
  });
  const detail = query.data;
  const title = detail?.title ?? detail?.workspaceName ?? fallbackTitle;
  const AUDIT_PREVIEW_LIMIT = 100;
  const visibleRequests =
    detail && !showAll && detail.requests.length > AUDIT_PREVIEW_LIMIT
      ? detail.requests.slice(0, AUDIT_PREVIEW_LIMIT)
      : (detail?.requests ?? []);
  const table = contentWidth >= 680;
  const accountText = (row: ConversationRequestRow) =>
    row.accountId && row.accountId !== UNATTRIBUTED_ACCOUNT_ID
      ? row.accountLabel ?? row.accountId
      : t("stats.accountUnattributed");
  const cacheText = (row: ConversationRequestRow) => {
    const value = requestCacheHit(row);
    return value === null ? "—" : percent(value, locale);
  };
  const speedText = (row: ConversationRequestRow) => {
    const value = requestTps(row);
    return value === null ? "—" : value.toFixed(1);
  };
  const firstTokenText = (row: ConversationRequestRow) =>
    row.firstTokenSeconds === null ? "—" : `${row.firstTokenSeconds.toFixed(1)}s`;
  const costText = (row: ConversationRequestRow) =>
    row.priced && row.cost !== null ? usd(row.cost, locale) : t("pricing.unpriced");
  const auditHeader = (label: string, width: number, align: "left" | "right" = "right") => (
    <Text style={{ ...font.caption, color: colors.foregroundMuted, width, textAlign: align }}>{label}</Text>
  );
  const auditCell = (text: string, width: number, color = colors.foreground, align: "left" | "right" = "right") => (
    <Text numberOfLines={1} style={{ ...font.caption, ...tabular, color, width, textAlign: align }}>
      {text}
    </Text>
  );

  return (
    <Modal open title={t("stats.auditTitle", { title })} onOpenChange={(open) => { if (!open) onClose(); }}>
      <Modal.Content>
        {query.isLoading ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: space.md }}>
            <ActivityIndicator size="small" color={colors.accent} />
            <Muted colors={colors}>{t("loading")}</Muted>
          </View>
        ) : query.error ? (
          <Callout colors={colors} tone="danger" icon="CircleAlert" title={errorMessage(query.error)} />
        ) : detail ? (
          <View style={{ gap: space.md }} onLayout={(event) => setContentWidth(event.nativeEvent.layout.width)}>
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
              <Badge
                colors={colors}
                label={t("stats.readoutRequests", {
                  count: detail.totals.requests,
                  value: integer(detail.totals.requests, locale),
                })}
              />
              <Badge
                colors={colors}
                label={t("stats.readoutTokens", {
                  value: tokens(detail.totals.input + detail.totals.cached + detail.totals.output),
                })}
              />
              <Badge
                colors={colors}
                tone={detail.totals.pricedRequests > 0 ? "accent" : "warning"}
                label={detail.totals.pricedRequests > 0 ? usd(detail.totals.cost, locale) : t("pricing.unpriced")}
              />
              {detail.unpricedRequests > 0 ? (
                <Badge
                  colors={colors}
                  tone="warning"
                  label={t("stats.auditUnpricedCount", { count: detail.unpricedRequests })}
                />
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={ti("request.note")}
                onHoverIn={() => setNoteVisible(true)}
                onHoverOut={() => setNoteVisible(false)}
                onPress={() => setNoteVisible((shown) => !shown)}
                hitSlop={6}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  height: 22,
                  paddingHorizontal: space.xs,
                  borderRadius: radius.pill,
                  backgroundColor: tint(colors.foreground, 0.06),
                }}
              >
                <Icon name="Info" size={13} color={colors.foregroundMuted} />
                <Text style={{ ...font.caption, color: colors.foregroundMuted }}>{ti("request.col.flags")}</Text>
              </Pressable>
            </View>

            {noteVisible ? <Muted colors={colors} small>{ti("request.note")}</Muted> : null}

            {detail.requests.length === 0 ? (
              <Muted colors={colors}>{t("stats.empty")}</Muted>
            ) : (
              <View style={{ gap: space.xs }}>
                {table ? (
                  <>
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "flex-end",
                        paddingHorizontal: space.xs,
                        paddingBottom: space.xs,
                        borderBottomWidth: 1,
                        borderBottomColor: colors.border,
                      }}
                    >
                      {auditHeader(ti("request.col.time"), 58, "left")}
                      <Text style={{ ...font.caption, color: colors.foregroundMuted, flex: 1 }}>{ti("request.col.model")}</Text>
                      {auditHeader(ti("request.col.input"), 52)}
                      {auditHeader(ti("request.col.cache"), 46)}
                      {auditHeader(ti("request.col.output"), 52)}
                      {auditHeader(ti("request.col.speed"), 54)}
                      {auditHeader(ti("request.col.firstToken"), 58)}
                      {auditHeader(ti("request.col.cost"), 58)}
                      <Text
                        style={{
                          ...font.caption,
                          color: colors.foregroundMuted,
                          width: 190,
                          paddingLeft: space.xs,
                        }}
                      >
                        {ti("request.col.flags")}
                      </Text>
                    </View>
                    <ScrollView style={{ maxHeight: 360 }} contentContainerStyle={{ gap: 2 }}>
                      {visibleRequests.map((row, idx) => (
                        <View
                          key={`${row.timestamp}-${idx}`}
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            minHeight: 38,
                            paddingHorizontal: space.xs,
                            paddingVertical: 4,
                            borderRadius: radius.sm,
                            backgroundColor: row.kind === "compaction" ? tint(colors.foreground, 0.05) : "transparent",
                          }}
                        >
                          {auditCell(
                            clockTime(row.timestamp, locale, true, detail.timeZone),
                            58,
                            colors.foregroundMuted,
                            "left",
                          )}
                          <View style={{ flex: 1, minWidth: 0 }}>
                            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                              <Text numberOfLines={1} style={{ ...font.small, fontWeight: "600", color: colors.foreground, flexShrink: 1 }}>
                                {row.model}
                              </Text>
                              {row.longContext ? <Badge colors={colors} tone="warning" label=">200K" /> : null}
                            </View>
                            <Text numberOfLines={1} style={{ ...font.caption, color: colors.foregroundMuted }}>
                              {accountText(row)}
                            </Text>
                          </View>
                          {auditCell(tokens(row.input), 52)}
                          {auditCell(cacheText(row), 46)}
                          {auditCell(tokens(row.output), 52)}
                          {auditCell(speedText(row), 54)}
                          {auditCell(firstTokenText(row), 58)}
                          {auditCell(costText(row), 58, row.priced ? colors.foreground : colors.statusWarning)}
                          <View style={{ width: 190, paddingLeft: space.xs }}>
                            <RequestFlagBadges colors={colors} row={row} t={ti} />
                          </View>
                        </View>
                      ))}
                      {!showAll && detail.requests.length > AUDIT_PREVIEW_LIMIT ? (
                        <Button
                          colors={colors}
                          size="sm"
                          variant="secondary"
                          label={t("stats.auditShowAll", { count: detail.requests.length })}
                          onPress={() => setShowAll(true)}
                        />
                      ) : null}
                    </ScrollView>
                  </>
                ) : (
                  <ScrollView style={{ maxHeight: 360 }} contentContainerStyle={{ gap: space.xs }}>
                    {visibleRequests.map((row, idx) => {
                      const speed = requestTps(row);
                      return (
                        <View
                          key={`${row.timestamp}-${idx}`}
                          style={{
                            paddingVertical: space.xs + 2,
                            paddingHorizontal: space.sm,
                            borderRadius: radius.md,
                            borderWidth: 1,
                            borderColor: colors.border,
                            backgroundColor: row.kind === "compaction" ? tint(colors.foreground, 0.05) : colors.surface1,
                            gap: 3,
                          }}
                        >
                          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                            <Text style={{ ...font.caption, ...tabular, color: colors.foregroundMuted }}>
                              {`${dayLabel(new Date(row.timestamp), locale, detail.timeZone)} ${clockTime(row.timestamp, locale, true, detail.timeZone)}`}
                            </Text>
                            <View style={{ flex: 1 }} />
                            <Text
                              style={{
                                ...font.caption,
                                ...tabular,
                                fontWeight: "600",
                                color: row.priced ? colors.foreground : colors.statusWarning,
                              }}
                            >
                              {costText(row)}
                            </Text>
                          </View>
                          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                            <Text style={{ ...font.small, fontWeight: "600", color: colors.foreground, flexShrink: 1 }}>
                              {row.model}
                            </Text>
                            {row.longContext ? <Badge colors={colors} tone="warning" label=">200K" /> : null}
                          </View>
                          <RequestFlagBadges colors={colors} row={row} t={ti} label={ti("request.col.flags")} />
                          <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: space.md, rowGap: 2 }}>
                            {[
                              [ti("request.col.input"), tokens(row.input)],
                              [ti("request.col.cache"), cacheText(row)],
                              [ti("request.col.output"), tokens(row.output)],
                              [
                                ti("request.col.speed"),
                                speed === null ? "—" : `${speed.toFixed(1)} ${ti("request.speedUnit")}`,
                              ],
                              [ti("request.col.firstToken"), firstTokenText(row)],
                            ].map(([label, value]) => (
                              <View key={label} style={{ flexDirection: "row", alignItems: "baseline", gap: 4 }}>
                                <Text style={{ ...font.caption, color: colors.foregroundMuted }}>{label}</Text>
                                <Text style={{ ...font.caption, ...tabular, color: colors.foreground }}>{value}</Text>
                              </View>
                            ))}
                          </View>
                          <Text selectable style={{ ...font.caption, color: colors.foreground }}>
                            {accountText(row)}
                          </Text>
                        </View>
                      );
                    })}
                    {!showAll && detail.requests.length > AUDIT_PREVIEW_LIMIT ? (
                      <Button
                        colors={colors}
                        size="sm"
                        variant="secondary"
                        label={t("stats.auditShowAll", { count: detail.requests.length })}
                        onPress={() => setShowAll(true)}
                      />
                    ) : null}
                  </ScrollView>
                )}
              </View>
            )}
          </View>
        ) : null}

        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
          {detail && detail.requests.length > 0 ? (
            <Button
              colors={colors}
              size="sm"
              variant="secondary"
              icon="Copy"
              label={t("stats.auditCopyCsv")}
              onPress={() => {
                void copyText(buildConversationCsv(detail.requests))
                  .then(() => toast.show(t("stats.auditCsvCopied"), { variant: "success", durationMs: 2500 }))
                  .catch((reason: unknown) => toast.error(errorMessage(reason)));
              }}
            />
          ) : null}
          <Button colors={colors} size="sm" variant="ghost" label={t("dialog.close")} onPress={onClose} />
        </View>
      </Modal.Content>
    </Modal>
  );
}

const TopConversationsCard = memo(function TopConversationsCard({
  visual,
  conversations,
  accountLabels,
  locale,
  compact,
  onOpenAgent,
  onInspectConversation,
}: {
  visual: ConsoleVisualTheme;
  conversations: readonly TopConversation[];
  accountLabels: ReadonlyMap<string, string>;
  locale: string;
  compact: boolean;
  onOpenAgent?: (agentId: string) => void;
  onInspectConversation(conv: TopConversation): void;
}) {
  const { t } = useTranslation(messages);
  const { colors } = visual;
  const [sortBy, setSortBy] = useState<TopConvSort>("cost");
  const [expanded, setExpanded] = useState(false);

  const sorted = useMemo(() => {
    const list = [...conversations];
    list.sort((left, right) => {
      if (sortBy === "requests") return right.requests - left.requests || right.cost - left.cost;
      if (sortBy === "tokens") {
        const lt = left.input + left.cached + left.output;
        const rt = right.input + right.cached + right.output;
        return rt - lt || right.cost - left.cost;
      }
      return right.cost - left.cost || right.input + right.cached + right.output - (left.input + left.cached + left.output);
    });
    return list.slice(0, 15);
  }, [conversations, sortBy]);

  const visible = expanded ? sorted : sorted.slice(0, 5);
  const hasMore = sorted.length > 5;

  return (
    <ConsoleCard visual={visual} style={{ padding: space.lg, gap: space.sm }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm, marginBottom: space.xs }}>
        <Text style={{ ...font.heading, color: colors.foreground, flex: 1, minWidth: 120 }}>
          {t("stats.topConversations")}
        </Text>
        <SegmentedControl<TopConvSort>
          visual={visual}
          value={sortBy}
          options={[
            { value: "cost", label: t("stats.col.cost") },
            { value: "tokens", label: t("stats.col.tokens") },
            { value: "requests", label: t("stats.col.requests") },
          ]}
          onChange={setSortBy}
        />
      </View>

      <View>
        {visible.map((conv, index) => {
          const totalTokens = conv.input + conv.cached + conv.output;
          const title = conv.title ?? conv.workspaceName ?? conv.conversationId.slice(0, 8);
          const accountText = conv.accountIds.map(id => accountLabels.get(id) ?? id).join(" · ");
          const meta = [
            conv.title && conv.workspaceName ? conv.workspaceName : null,
            conv.primaryModel,
          ]
            .filter(Boolean)
            .join(" · ");
          const openable = Boolean(conv.agentId && onOpenAgent);
          return (
            <Pressable
              key={conv.conversationId}
              accessibilityRole="button"
              onPress={() => onInspectConversation(conv)}
              style={(state) => ({
                flexDirection: compact ? "column" : "row",
                alignItems: compact ? "stretch" : "center",
                gap: compact ? space.xs : space.md,
                paddingVertical: space.sm + 2,
                paddingHorizontal: space.xs,
                marginHorizontal: -space.xs,
                borderRadius: radius.md,
                borderTopWidth: index === 0 ? 0 : 1,
                borderTopColor: colors.border,
                backgroundColor: (state as PressState).hovered ? tint(colors.foreground, 0.03) : "transparent",
              })}
            >
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                  <Text numberOfLines={1} style={{ ...font.small, fontWeight: "600", color: colors.foreground, flexShrink: 1 }}>
                    {title}
                  </Text>
                  {conv.isSubagent ? <Badge colors={colors} label={t("stats.scope.subagent")} /> : null}
                </View>
                <Text style={{ ...font.caption, color: colors.foreground }}>{accountText}</Text>
                {meta ? (
                  <Text numberOfLines={1} style={{ ...font.caption, color: colors.foregroundMuted }}>
                    {meta}
                  </Text>
                ) : null}
              </View>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
                <Text numberOfLines={1} style={{ ...font.caption, ...tabular, color: colors.foregroundMuted }}>
                  {t("stats.readoutRequests", { count: conv.requests, value: integer(conv.requests, locale) })}
                </Text>
                <Text numberOfLines={1} style={{ ...font.caption, ...tabular, color: colors.foregroundMuted, minWidth: 52, textAlign: "right" }}>
                  {tokens(totalTokens)}
                </Text>
                <Text numberOfLines={1} style={{ ...font.small, ...tabular, fontWeight: "600", color: colors.foreground, minWidth: 64, textAlign: "right" }}>
                  {conv.pricedRequests > 0 ? usdFixed(conv.cost, locale) : "—"}
                </Text>
                {openable ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("dialog.agentsOpen")}
                    onPress={(event) => {
                      event.stopPropagation?.();
                      onOpenAgent?.(conv.agentId!);
                    }}
                    style={(state) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                      paddingLeft: space.sm + 2,
                      paddingRight: space.sm,
                      height: 26,
                      borderRadius: radius.sm,
                      borderWidth: 1,
                      borderColor: (state as PressState).hovered ? visual.borderStrong : colors.border,
                      backgroundColor: (state as PressState).hovered ? tint(colors.foreground, 0.05) : "transparent",
                    })}
                  >
                    <Text style={{ ...font.caption, fontWeight: "500", color: colors.foreground }}>
                      {t("dialog.agentsOpen")}
                    </Text>
                    <Icon name="ArrowUpRight" size={12} color={colors.foregroundMuted} />
                  </Pressable>
                ) : null}
              </View>
            </Pressable>
          );
        })}
      </View>

      {hasMore ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => setExpanded((current) => !current)}
          style={{ alignSelf: "flex-start", paddingTop: space.xs }}
        >
          <Text style={{ ...font.caption, fontWeight: "500", color: colors.accent }}>
            {expanded ? t("subagents.less") : t("stats.showAllConversations", { count: sorted.length })}
          </Text>
        </Pressable>
      ) : null}
    </ConsoleCard>
  );
});

type AccountChoice = { accountId: string; label: string; description?: string };

function AccountSelect({ visual, modalColors, choices, value, onChange }: {
  visual: ConsoleVisualTheme;
  /** The host's colors: the account list opens in its Modal. */
  modalColors: Colors;
  choices: readonly AccountChoice[]; value: string | null; onChange(id: string | null): void;
}) {
  const { t } = useTranslation(messages);
  const { colors } = visual;
  const [open, setOpen] = useState(false);
  const all = t("stats.accountAll");
  const label = choices.find(item => item.accountId === value)?.label ?? value ?? all;
  return (
    <View style={{ maxWidth: "100%", flexShrink: 1 }}>
      <Pressable accessibilityRole="button" accessibilityLabel={t("stats.selectAccount", { account: label })}
        accessibilityState={{ expanded: open }} onPress={() => setOpen(true)}
        style={(state) => ({ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md,
          minHeight: 32, borderRadius: radius.md, backgroundColor: colors.surface2,
          borderColor: open || (state as PressState).hovered ? visual.borderStrong : colors.border, borderWidth: 1 })}>
        <Icon name="UserRound" size={14} color={colors.foregroundMuted} />
        <Text numberOfLines={1} style={{ ...font.small, flexShrink: 1, color: colors.foreground }}>{label}</Text>
        <Icon name="ChevronDown" size={14} color={colors.foregroundMuted} />
      </Pressable>
      {open ? (
        <Modal open title={t("stats.colAccount")} onOpenChange={setOpen}>
          <Modal.Content>
            <AccountChoiceList colors={modalColors} choices={choices} value={value} all={all}
              onPick={(id) => { onChange(id); setOpen(false); }} />
          </Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}

/** The account options, painted with the host's colors inside its Modal. */
function AccountChoiceList({ colors, choices, value, all, onPick }: {
  colors: Colors; choices: readonly AccountChoice[]; value: string | null; all: string; onPick(id: string | null): void;
}) {
  return (
    <ScrollView style={{ maxHeight: 360 }}>
      {[{ accountId: "", label: all, description: undefined }, ...choices].map(item => {
        const selected = item.accountId === (value ?? "");
        return (
          <Pressable key={item.accountId} accessibilityRole="button" accessibilityState={{ selected }}
            onPress={() => onPick(item.accountId || null)}
            style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44, padding: space.sm,
              borderRadius: radius.md, backgroundColor: selected ? tint(colors.accent, 0.12) : colors.surface0 }}>
            <View style={{ flex: 1 }}>
              <Text style={{ ...font.body, color: colors.foreground }}>{item.label}</Text>
              {item.description ? <Muted colors={colors} small>{item.description}</Muted> : null}
            </View>
            {selected ? <Icon name="Check" size={16} color={colors.accent} /> : null}
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

type WeeklyEstimates = Readonly<Record<string, readonly WeeklyPoolEstimate[]>>;

function estimateBadge(estimate: WeeklyPoolEstimate, t: Translate): { label: string; tone: "neutral" | "success" | "accent" | "warning" } {
  if (estimate.source === "historical") return { label: t("stats.estimate.badge.historical"), tone: "neutral" };
  if (estimate.confidence === "high") return { label: t("stats.estimate.badge.high"), tone: "success" };
  if (estimate.confidence === "medium") return { label: t("stats.estimate.badge.medium"), tone: "accent" };
  return { label: t("stats.estimate.badge.low"), tone: "warning" };
}

function originsText(estimate: WeeklyPoolEstimate, locale: string, t: Translate): string {
  return t("stats.estimate.origins", {
    cliCost: usd(estimate.origins.cli.costUsd, locale),
    cliRequests: integer(estimate.origins.cli.requests, locale),
    ideCost: usd(estimate.origins.ide.costUsd, locale),
    ideRequests: integer(estimate.origins.ide.requests, locale),
  });
}

/** A dollar readout: caption, figure in the foreground color, and a muted foot line. */
function EstimateFigure({ visual, label, value, foot }: {
  visual: ConsoleVisualTheme; label: string; value: string; foot: string;
}) {
  const { colors } = visual;
  return (
    <View style={{ flex: 1, minWidth: 140, gap: 2 }}>
      <Text numberOfLines={1} style={{ ...font.caption, color: colors.foregroundMuted }}>{label}</Text>
      <Text style={{ ...font.title, ...tabular, color: colors.foreground }}>{value}</Text>
      <Text style={{ ...font.caption, ...tabular, color: colors.foregroundMuted }}>{foot || "\u00a0"}</Text>
    </View>
  );
}

function PoolEstimateView({ visual, estimate, locale, t }: {
  visual: ConsoleVisualTheme; estimate: WeeklyPoolEstimate; locale: string; t: Translate;
}) {
  const { colors } = visual;
  const badge = estimateBadge(estimate, t);
  const limit = estimate.estimatedLimitUsd ?? 0;
  const fraction = estimate.remainingFraction;
  return (
    <View style={{ gap: space.sm }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Text numberOfLines={1} style={{ ...font.body, fontWeight: "600", color: colors.foreground, flex: 1 }}>{estimate.label}</Text>
        <Badge colors={colors} label={badge.label} tone={badge.tone} />
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: space.lg, rowGap: space.md }}>
        <EstimateFigure
          visual={visual}
          label={t("stats.estimate.remaining")}
          value={estimate.remainingUsd !== null ? approxUsd(estimate.remainingUsd, locale) : t("stats.estimate.pendingRefresh")}
          foot={[
            fraction !== null ? percent(fraction, locale) : "",
            estimate.remainingTokens !== null ? t("stats.estimate.tokensEquivalent", { value: tokens(estimate.remainingTokens) }) : "",
          ].filter(Boolean).join(" · ")}
        />
        <EstimateFigure
          visual={visual}
          label={t("stats.estimate.limit")}
          value={approxUsd(limit, locale)}
          foot={estimate.estimatedLimitTokens !== null ? t("stats.estimate.tokensTotal", { value: tokens(estimate.estimatedLimitTokens) }) : ""}
        />
      </View>
      {fraction !== null ? <ConsoleBar visual={visual} fraction={fraction} tone={remainingTone(fraction)} height={6} /> : null}
      <Muted colors={colors} small>{originsText(estimate, locale, t)}</Muted>
      {estimate.excludedExternalFraction >= 0.015 ? (
        <Muted colors={colors} small>
          {t("stats.estimate.excluded", { value: percent(estimate.excludedExternalFraction, locale) })}
        </Muted>
      ) : null}
    </View>
  );
}

function EstimateHeading({ visual, title }: { visual: ConsoleVisualTheme; title: string }) {
  return <Text style={{ ...font.heading, color: visual.colors.foreground }}>{title}</Text>;
}

function SingleAccountEstimate({ visual, estimates, locale, t }: {
  visual: ConsoleVisualTheme; estimates: readonly WeeklyPoolEstimate[]; locale: string; t: Translate;
}) {
  const { colors } = visual;
  const ready = estimates.filter(item => item.estimatedLimitUsd !== null);
  if (ready.length > 0) {
    const waiting = estimates.filter(item => item.estimatedLimitUsd === null && item.status === "unstarted");
    return (
      <ConsoleCard visual={visual} style={{ padding: space.lg, gap: space.md }}>
        <EstimateHeading visual={visual} title={t("stats.estimate.title")} />
        {ready.map((estimate, index) => (
          <View key={estimate.pool} style={{ gap: space.md }}>
            {index > 0 ? <Divider colors={colors} /> : null}
            <PoolEstimateView visual={visual} estimate={estimate} locale={locale} t={t} />
          </View>
        ))}
        {waiting.length > 0 ? (
          <Muted colors={colors} small>{t("stats.estimate.unstarted", { pools: waiting.map(item => item.label).join(", ") })}</Muted>
        ) : null}
      </ConsoleCard>
    );
  }
  const blocked = estimates.some(item => item.blockedByUnpriced);
  const observed = estimates.reduce<WeeklyPoolEstimate | null>((best, item) => {
    const requests = item.origins.cli.requests + item.origins.ide.requests;
    return requests > 0 && (!best || requests > best.origins.cli.requests + best.origins.ide.requests) ? item : best;
  }, null);
  return (
    <ConsoleCard visual={visual} style={{ padding: space.lg, gap: space.xs }}>
      <EstimateHeading visual={visual} title={t("stats.estimate.title")} />
      <Muted colors={colors}>{blocked ? t("stats.estimate.blockedByUnpriced") : t("stats.estimate.gathering")}</Muted>
      {observed ? <Muted colors={colors} small>{originsText(observed, locale, t)}</Muted> : null}
    </ConsoleCard>
  );
}

function AllAccountsEstimate({ visual, choices, estimatesByEmail, locale, t, onSelectAccount }: {
  visual: ConsoleVisualTheme;
  choices: readonly AccountChoice[];
  estimatesByEmail: WeeklyEstimates;
  locale: string;
  t: Translate;
  onSelectAccount(accountId: string): void;
}) {
  const rows = choices.flatMap(choice => {
    if (choice.accountId === UNATTRIBUTED_ACCOUNT_ID) return [];
    const pools = (estimatesByEmail[choice.accountId] ?? []).filter(item => item.estimatedLimitUsd !== null);
    if (pools.length === 0) return [];
    // Remaining and limit must cover the same pools: pools awaiting a refresh (remainingUsd null) are left out of a pair.
    const knownPools = pools.filter(item => item.remainingUsd !== null);
    const scope = knownPools.length > 0 ? knownPools : pools;
    const sum = (pick: (item: WeeklyPoolEstimate) => number | null): number | null => {
      let total: number | null = null;
      for (const item of scope) {
        const value = pick(item);
        if (value !== null) total = (total ?? 0) + value;
      }
      return total;
    };
    return [{
      accountId: choice.accountId,
      label: choice.label,
      limitUsd: sum(item => item.estimatedLimitUsd) ?? 0,
      remainingUsd: sum(item => item.remainingUsd),
      limitTokens: sum(item => item.estimatedLimitTokens),
      remainingTokens: sum(item => item.remainingTokens),
    }];
  });
  if (rows.length === 0) return null;
  const { colors } = visual;
  const known = rows.filter(row => row.remainingUsd !== null);
  const totalLimit = known.reduce((acc, row) => acc + row.limitUsd, 0);
  const totalRemaining = known.reduce((acc, row) => acc + (row.remainingUsd ?? 0), 0);
  const totalLimitTokens = known.reduce((acc, row) => acc + (row.limitTokens ?? 0), 0);
  const totalRemainingTokens = known.reduce((acc, row) => acc + (row.remainingTokens ?? 0), 0);
  return (
    <ConsoleCard visual={visual} style={{ padding: space.lg, gap: space.md }}>
      <View style={{ gap: 2 }}>
        <EstimateHeading visual={visual} title={t("stats.estimate.allTitle")} />
        <Muted colors={colors} small>{t("stats.estimate.allHint", { count: rows.length })}</Muted>
      </View>
      {known.length > 0 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: space.lg, rowGap: space.md }}>
          <EstimateFigure
            visual={visual}
            label={t("stats.estimate.remaining")}
            value={approxUsd(totalRemaining, locale)}
            foot={totalRemainingTokens > 0 ? t("stats.estimate.tokensEquivalent", { value: tokens(totalRemainingTokens) }) : ""}
          />
          <EstimateFigure
            visual={visual}
            label={t("stats.estimate.limit")}
            value={approxUsd(totalLimit, locale)}
            foot={totalLimitTokens > 0 ? t("stats.estimate.tokensTotal", { value: tokens(totalLimitTokens) }) : ""}
          />
        </View>
      ) : null}
      <View>
        {rows.map((row, index) => {
          const fraction = row.remainingUsd !== null && row.limitUsd > 0 ? Math.min(1, row.remainingUsd / row.limitUsd) : null;
          return (
            <View key={row.accountId}>
              {index > 0 ? <Divider colors={colors} /> : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("stats.estimate.openAccount", { account: row.label })}
                onPress={() => onSelectAccount(row.accountId)}
                style={(state) => ({
                  gap: 6,
                  paddingVertical: space.sm + 2,
                  paddingHorizontal: space.xs,
                  borderRadius: radius.sm,
                  backgroundColor: state.pressed || (state as PressState).hovered ? tint(colors.foreground, 0.05) : "transparent",
                })}
              >
                <View style={{ flexDirection: "row", alignItems: "baseline", gap: space.sm }}>
                  <Text numberOfLines={1} style={{ ...font.small, color: colors.foreground, flex: 1 }}>{row.label}</Text>
                  <Text style={{ ...font.small, ...tabular, fontWeight: "600", color: colors.foreground }}>
                    {row.remainingUsd !== null
                      ? t("stats.estimate.rowValue", { remaining: approxUsd(row.remainingUsd, locale), limit: approxUsd(row.limitUsd, locale) })
                      : approxUsd(row.limitUsd, locale)}
                  </Text>
                </View>
                {fraction !== null ? <ConsoleBar visual={visual} fraction={fraction} tone={remainingTone(fraction)} height={5} /> : null}
              </Pressable>
            </View>
          );
        })}
      </View>
    </ConsoleCard>
  );
}

type AuditTarget = {
  conversationId: string;
  fallbackTitle: string;
  accountId: string | null;
  range: StatsRange;
  model: string | null;
};

type FocusConversationId = string;

export const UsageSection = memo(function UsageSection({
  visual,
  modalColors,
  width,
  compact,
  accounts,
  focusConversationId,
  onOpenAgent,
  onWeeklyEstimatesChange,
}: {
  visual: ConsoleVisualTheme;
  /** The host's colors, for everything this section opens in the host's Modal. */
  modalColors: Colors;
  width: number;
  compact: boolean;
  accounts: readonly AccountSummary[];
  /** Conversation id from the console screen param; opens its bill once per distinct value. */
  focusConversationId?: string | null;
  onOpenAgent?: (agentId: string) => void;
  onWeeklyEstimatesChange?: (estimates: WeeklyEstimates) => void;
}) {
  const { t, locale } = useTranslation(messages);
  const { t: ti } = useTranslation(insightsMessages);
  const colors = visual.colors;
  const [range, setRange] = useState<StatsRange>("weekly");
  const [scope, setScope] = useState<StatsScope>("all");
  const [{ accountId, userPickedAccount }, dispatchAccount] = useReducer(updateAccountFilter, accounts, initialAccountFilter);
  const [selectedModel, setSelectedModel] = useState<string | null>(null);
  const [metric, setMetric] = useState<ChartMetric>("tokens");
  const [pricingOpen, setPricingOpen] = useState<{ open: boolean; focusKey?: string | null }>({ open: false });
  const [auditTarget, setAuditTarget] = useState<AuditTarget | null>(null);
  const lastHandledFocusId = useRef<FocusConversationId | null>(null);
  const read = useRpc(usageStatsRpc);
  const query = useQuery({
    queryKey: ["antigravity-accounts", "stats", "email", range, scope, accountId ?? "", selectedModel ?? ""],
    queryFn: () =>
      read({
        range,
        scope,
        ...(accountId ? { accountId } : {}),
        ...(selectedModel ? { model: selectedModel } : {}),
      }),
    refetchInterval: 60_000,
    staleTime: 30_000,
    // Keep the dashboard mounted while fetching a different range or filter.
    placeholderData: (previous) => previous,
  });
  const stats = query.data;
  useEffect(() => {
    if (!focusConversationId) return;
    if (!shouldOpenFocusConversation(focusConversationId, lastHandledFocusId.current)) return;
    lastHandledFocusId.current = focusConversationId;
    const known = stats?.topConversations.find((conv) => conv.conversationId === focusConversationId);
    setAuditTarget({
      conversationId: focusConversationId,
      fallbackTitle: known?.title ?? known?.workspaceName ?? focusConversationId.slice(0, 8),
      accountId: null,
      range: "30d",
      model: null,
    });
  }, [focusConversationId, stats]);
  const gap = compact ? space.md : space.lg;
  // The console caps its content at 980 points, so six tiles never fit in one row.
  const columns = width >= 600 ? 3 : 2;
  const tileWidth = Math.floor((width - gap * (columns - 1)) / columns);
  const totals = useMemo(() => (stats ? derive(stats.totals) : null), [stats]);
  const sparklines = useMemo(() => {
    if (!stats) {
      return {
        tokens: [] as Array<number | null>,
        cost: [] as Array<number | null>,
        requests: [] as Array<number | null>,
        tps: [] as Array<number | null>,
        firstToken: [] as Array<number | null>,
      };
    }
    const tokensSeries: number[] = [];
    const costSeries: number[] = [];
    const requestsSeries: number[] = [];
    const tpsSeries: Array<number | null> = [];
    const firstTokenSeries: Array<number | null> = [];
    for (const bin of stats.bins) {
      const figures = derive(bin);
      tokensSeries.push(figures.totalTokens);
      costSeries.push(bin.cost);
      requestsSeries.push(bin.requests);
      tpsSeries.push(figures.tps);
      firstTokenSeries.push(figures.firstToken);
    }
    return {
      tokens: tokensSeries,
      cost: costSeries,
      requests: requestsSeries,
      tps: tpsSeries,
      firstToken: firstTokenSeries,
    };
  }, [stats]);
  const handleEditPricing = useCallback((pricingKey: string) => {
    setPricingOpen({ open: true, focusKey: pricingKey });
  }, []);
  const handleSelectAccount = useCallback((next: string | null) => {
    dispatchAccount({ type: "pick", accountId: next });
    setSelectedModel(null);
  }, []);
  const handleInspectConversation = useCallback((conv: TopConversation) => {
    setAuditTarget({
      conversationId: conv.conversationId,
      fallbackTitle: conv.title ?? conv.workspaceName ?? conv.conversationId.slice(0, 8),
      accountId,
      range,
      model: selectedModel,
    });
  }, [accountId, range, selectedModel]);
  const hasSubagents = (stats?.breakdown.subagent.requests ?? 0) > 0;
  const catalog = stats?.availableAccounts;
  const activeEmail = stats?.activeEmail;
  const choices = useMemo(() => {
    const items = new Map<string, AccountChoice>();
    for (const entry of catalog ?? []) {
      items.set(entry.accountId, { ...entry, label: entry.accountId === UNATTRIBUTED_ACCOUNT_ID
        ? t("stats.accountUnattributed") : entry.label });
    }
    for (const slot of accounts) {
      const email = slot.email?.trim().toLowerCase();
      if (!email || slot.status === "signed-out") continue;
      const current = items.get(email);
      const alias = slot.kind === "profile" && slot.label !== email ? slot.label : undefined;
      items.set(email, { accountId: email, label: email, description: alias ?? current?.description });
    }
    if (activeEmail && items.has(activeEmail)) {
      const active = items.get(activeEmail)!;
      active.description = [t("stats.systemActive"), active.description].filter(Boolean).join(" · ");
    }
    return [...items.values()].sort((a, b) => {
      if (a.accountId === activeEmail) return -1;
      if (b.accountId === activeEmail) return 1;
      if (a.accountId === UNATTRIBUTED_ACCOUNT_ID) return 1;
      if (b.accountId === UNATTRIBUTED_ACCOUNT_ID) return -1;
      return a.label.localeCompare(b.label);
    });
  }, [accounts, catalog, activeEmail, t]);
  const accountLabels = useMemo(() => new Map(choices.map(item => [item.accountId, item.label])), [choices]);
  const accountEntries = useMemo<AccountBreakdownRow[]>(() => {
    const byId = new Map(stats?.accounts.map(entry => [entry.accountId, entry]));
    return choices.map(item => ({
      ...(byId.get(item.accountId) ?? { ...ZERO_TOTALS, conversations: 0 }), accountId: item.accountId, label: item.label,
    }));
  }, [choices, stats]);
  const multipleAccounts = accounts.length > 1 || choices.length > 1;
  const showAccountControls = multipleAccounts || (userPickedAccount && accountId !== null);
  const generatedAt = stats?.generatedAt;
  const autoEmail = activeEmail ?? signedInDefaultProfileEmail(accounts);
  useEffect(() => {
    if (!userPickedAccount && !query.isPlaceholderData && generatedAt) {
      dispatchAccount({ type: "sync", activeEmail: autoEmail, multiple: multipleAccounts, observedAt: Date.parse(generatedAt) });
    }
  }, [userPickedAccount, query.isPlaceholderData, generatedAt, autoEmail, multipleAccounts]);
  const showRangeText = canShowUsagePeriod(range, stats?.range, query.isPlaceholderData);
  const accountWeeklyEstimates = stats?.accountWeeklyEstimates;
  const isPlaceholder = query.isPlaceholderData;
  useEffect(() => {
    if (accountWeeklyEstimates && !isPlaceholder) onWeeklyEstimatesChange?.(accountWeeklyEstimates);
  }, [accountWeeklyEstimates, isPlaceholder, onWeeklyEstimatesChange]);
  const unpriced = stats ? stats.totals.requests - stats.totals.pricedRequests : 0;
  const tile = (key: ChartMetric) => ({
    visual,
    width: tileWidth,
    compact,
    label: t(METRIC_LABEL[key]),
    selected: metric === key,
    onPress: () => setMetric(key),
  });

  return (
    <View style={{ gap: space.md }}>
      <View style={{ gap: space.sm }}>
        <ConsoleSectionHeader
          visual={visual}
          title={t("stats.title")}
          right={
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
              <Button
                colors={colors}
                size="sm"
                variant="secondary"
                icon="DollarSign"
                label={compact ? "" : t("pricing.button")}
                accessibilityLabel={t("pricing.button")}
                onPress={() => setPricingOpen({ open: true, focusKey: null })}
              />
              {hasSubagents || scope !== "all" ? (
                <SegmentedControl<StatsScope>
                  visual={visual}
                  value={scope}
                  options={[
                    { value: "all", label: t("stats.scope.all") },
                    { value: "main", label: t("stats.scope.main") },
                    { value: "subagent", label: t("stats.scope.subagent") },
                  ]}
                  onChange={(next) => {
                    setScope(next);
                    setSelectedModel(null);
                  }}
                />
              ) : null}
            </View>
          }
        />
        {showAccountControls || selectedModel ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
            {showAccountControls ? (
              <AccountSelect visual={visual} modalColors={modalColors} choices={choices} value={accountId} onChange={handleSelectAccount} />
            ) : null}
            {selectedModel ? (
              <Button colors={colors} size="sm" variant="ghost" icon="X" label={t("stats.filterModel", { model: selectedModel })}
                onPress={() => setSelectedModel(null)} />
            ) : null}
          </View>
        ) : null}
      </View>

      <ActivityCalendar visual={visual} width={width} compact={compact} scope={scope} accountId={accountId} model={selectedModel} />

      <View style={{ gap: space.xs }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
          <SegmentedControl<StatsRange>
            visual={visual} value={range} onChange={setRange}
            options={[
              { value: "weekly", label: t("stats.range.weekly") },
              { value: "24h", label: t("stats.range.24h") },
              { value: "7d", label: t("stats.range.7d") },
              { value: "30d", label: t("stats.range.30d") },
            ]}
          />
        </View>
        {stats ? (
          <Text selectable style={{ ...font.small, ...tabular, color: colors.foregroundMuted }}>
            {showRangeText ? windowText(stats, locale, t) : t("loading")}
            {showRangeText && stats.range === "weekly" && stats.weeklyWindow?.accountId && !accountId && showAccountControls
              ? ` · ${t("stats.weeklyAnchor", { email: stats.weeklyWindow.accountId })}` : ""}
          </Text>
        ) : query.isFetching ? <ActivityIndicator size="small" color={colors.accent} /> : null}
        {query.error ? <Muted colors={colors}>{errorMessage(query.error)}</Muted> : null}
      </View>

      <View style={{ gap: space.md, opacity: query.isPlaceholderData ? 0.6 : 1 }}>
        {showRangeText && stats && stats.range === "weekly" && accountId !== UNATTRIBUTED_ACCOUNT_ID ? (
          accountId === null && multipleAccounts ? (
            <AllAccountsEstimate
              visual={visual}
              choices={choices}
              estimatesByEmail={stats.accountWeeklyEstimates}
              locale={locale}
              t={t}
              onSelectAccount={handleSelectAccount}
            />
          ) : stats.weeklyEstimates.length > 0 ? (
            <SingleAccountEstimate visual={visual} estimates={stats.weeklyEstimates} locale={locale} t={t} />
          ) : null
        ) : null}
        <View accessibilityRole="tablist" style={{ flexDirection: "row", flexWrap: "wrap", gap }}>
          <StatTile
            {...tile("tokens")}
            value={totals ? tokens(totals.totalTokens) : "—"}
            foot={
              totals && stats
                ? [
                    t("stats.tokensSplit", { input: tokens(totals.prompt), output: tokens(stats.totals.output) }),
                    stats.totals.compactions > 0 ? ti("compactions", { count: stats.totals.compactions }) : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")
                : " "
            }
          >
            <MiniColumns visual={visual} selected={metric === "tokens"} values={sparklines.tokens} />
          </StatTile>
          <StatTile
            {...tile("cost")}
            value={totals?.cost !== null && totals?.cost !== undefined ? usd(totals.cost, locale) : "—"}
            foot={
              totals?.costPerRequest !== null && totals?.costPerRequest !== undefined
                ? unpriced > 0
                  ? t("stats.costWithUnpriced", { avg: usd(totals.costPerRequest, locale), unpriced })
                  : stats?.hasCustomPricing
                    ? t("stats.costAvgCustom", { avg: usd(totals.costPerRequest, locale) })
                    : t("stats.costAvg", { avg: usd(totals.costPerRequest, locale) })
                : totals && totals.requests > 0
                  ? t("stats.costAllUnpriced")
                  : " "
            }
          >
            <MiniColumns visual={visual} selected={metric === "cost"} values={sparklines.cost} />
          </StatTile>
          <StatTile
            {...tile("requests")}
            value={totals ? integer(totals.requests, locale) : "—"}
            foot={
              stats
                ? hasSubagents && scope === "all" && !selectedModel
                  ? t("stats.splitSummary", {
                      main: integer(stats.breakdown.main.requests, locale),
                      subagent: integer(stats.breakdown.subagent.requests, locale),
                    })
                  : t("stats.conversations", { count: stats.conversations, value: integer(stats.conversations, locale) })
                : " "
            }
          >
            <MiniColumns visual={visual} selected={metric === "requests"} values={sparklines.requests} />
          </StatTile>
          <StatTile
            {...tile("tps")}
            value={tpsLabel(totals?.tps ?? null)}
            unit="tok/s"
            foot={totals?.output !== null && totals?.output !== undefined ? t("stats.avgOutput", { value: tokens(Math.round(totals.output)) }) : " "}
          >
            <MiniColumns visual={visual} selected={metric === "tps"} values={sparklines.tps} />
          </StatTile>
          <StatTile
            {...tile("cache")}
            value={totals?.cacheRate !== null && totals?.cacheRate !== undefined ? percent(totals.cacheRate, locale) : "—"}
            foot={stats ? t("stats.cachedTokens", { value: tokens(stats.totals.cached) }) : " "}
          >
            <View style={{ paddingBottom: 4 }}>
              <ConsoleBar
                visual={visual}
                fraction={totals?.cacheRate ?? 0}
                tone={totals?.cacheRate === null ? "neutral" : "accent"}
                height={6}
              />
            </View>
          </StatTile>
          <StatTile
            {...tile("firstToken")}
            value={totals?.firstToken !== null && totals?.firstToken !== undefined ? secondsLabel(totals.firstToken).replace(" s", "") : "—"}
            unit="s"
            foot={totals?.context !== null && totals?.context !== undefined ? t("stats.avgContext", { value: tokens(Math.round(totals.context)) }) : " "}
          >
            <MiniColumns visual={visual} selected={metric === "firstToken"} values={sparklines.firstToken} />
          </StatTile>
        </View>

        {stats && stats.totals.requests === 0 ? (
          <ConsoleCard visual={visual} style={{ padding: space.xl, alignItems: "center" }}>
            <Muted colors={colors}>{t("stats.empty")}</Muted>
          </ConsoleCard>
        ) : null}
        {stats && stats.totals.requests > 0 ? (
          <MetricChart visual={visual} stats={stats} metric={metric} locale={locale} compact={compact || width < 640} />
        ) : null}
        {stats && showAccountControls ? (
          <AccountTable
            visual={visual}
            rowsData={accountEntries}
            locale={locale}
            wide={width >= 820}
            selectedAccountId={accountId}
            onSelectAccount={handleSelectAccount}
          />
        ) : null}
        {stats && stats.totals.requests > 0 ? (
          <>
            {stats.models.length > 0 ? (
              <>
                <ModelTable
                  visual={visual}
                  stats={stats}
                  locale={locale}
                  wide={width >= 820}
                  selectedModel={selectedModel}
                  onSelectModel={setSelectedModel}
                  onEditPricing={handleEditPricing}
                />
                <ModelHealthCard visual={visual} models={stats.models} locale={locale} wide={width >= 720} />
              </>
            ) : null}
            {stats.topConversations.length > 0 ? (
              <TopConversationsCard
                visual={visual}
                conversations={stats.topConversations}
                accountLabels={accountLabels}
                locale={locale}
                compact={compact || width < 640}
                onOpenAgent={onOpenAgent}
                onInspectConversation={handleInspectConversation}
              />
            ) : null}
          </>
        ) : null}
      </View>

      {pricingOpen.open ? (
        <PricingDialog colors={modalColors} focusKey={pricingOpen.focusKey} onClose={() => setPricingOpen({ open: false })} />
      ) : null}
      {auditTarget ? (
        <ConversationAuditDialog
          colors={modalColors}
          conversationId={auditTarget.conversationId}
          fallbackTitle={auditTarget.fallbackTitle}
          accountId={auditTarget.accountId}
          range={auditTarget.range}
          model={auditTarget.model}
          locale={locale}
          onClose={() => setAuditTarget(null)}
        />
      ) : null}
    </View>
  );
});
